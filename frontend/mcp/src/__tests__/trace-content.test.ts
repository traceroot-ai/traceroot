import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SQL_DEFAULT_ROWS } from "../server.js";
import {
  dropFields,
  keepFailingSpans,
  traceNarrowing,
  withholdTraceContent,
} from "../trace-content.js";

/** The schema get_sql_schema returns, as the mock rest serves it. */
const sqlFixture = JSON.parse(
  readFileSync(new URL("../../fixtures/sql.json", import.meta.url), "utf8"),
) as { schema: { tables: { name: string; columns: { name: string }[] }[] } };

const trace = { trace_id: "t1", input: "in", output: "out", metadata: { k: 1 }, spans: [] };

describe("withholdTraceContent", () => {
  it("drops trace-level content when no fields are named (the API's skeleton default)", () => {
    expect(withholdTraceContent(trace, {})).toEqual({ trace_id: "t1", spans: [] });
  });

  it("drops trace-level content under the skeleton projection", () => {
    expect(withholdTraceContent(trace, { fields: "skeleton" })).toEqual({
      trace_id: "t1",
      spans: [],
    });
  });

  it("keeps everything under full", () => {
    expect(withholdTraceContent(trace, { fields: "full" })).toEqual(trace);
  });

  it("reads group names case-insensitively, as the API does", () => {
    expect(withholdTraceContent(trace, { fields: "FULL" })).toEqual(trace);
    expect(withholdTraceContent(trace, { fields: " Io " })).toEqual({
      trace_id: "t1",
      input: "in",
      output: "out",
      spans: [],
    });
  });

  it("keeps only the groups asked for", () => {
    expect(withholdTraceContent(trace, { fields: "core, io" })).toEqual({
      trace_id: "t1",
      input: "in",
      output: "out",
      spans: [],
    });
    expect(withholdTraceContent(trace, { fields: "metadata" })).toEqual({
      trace_id: "t1",
      metadata: { k: 1 },
      spans: [],
    });
  });

  it("leaves a non-object result alone", () => {
    expect(withholdTraceContent(null, {})).toBeNull();
    expect(withholdTraceContent([1], {})).toEqual([1]);
  });
});

describe("keepFailingSpans", () => {
  const span = (span_id: string, parent_span_id: string | null, status = "OK") => ({
    span_id,
    parent_span_id,
    status,
  });

  it("keeps each ERROR span and every span above it, up to the root", () => {
    const spans = [
      span("root", null),
      span("agent", "root"),
      span("tool", "agent"),
      span("llm", "tool"),
      span("other", "root"),
      span("fail", "llm", "ERROR"),
      span("late", "agent"),
    ];
    expect([...keepFailingSpans(spans, "spans")!].sort()).toEqual([0, 1, 2, 3, 5]);
  });

  it("keeps nothing in a trace without an error", () => {
    const spans = [span("root", null), span("a", "root"), span("b", "a")];
    expect(keepFailingSpans(spans, "spans")?.size).toBe(0);
  });

  it("keeps every failing span and the ancestors they share once", () => {
    const spans = [
      span("root", null),
      span("a", "root"),
      span("b", "root"),
      span("a1", "a", "ERROR"),
      span("b1", "b"),
      span("b2", "b1", "ERROR"),
      span("c", "root"),
    ];
    expect([...keepFailingSpans(spans, "spans")!].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("stops at a parent the trace does not hold, and at a loop", () => {
    const spans = [
      span("root", null),
      span("orphan", "not-exported-yet"),
      span("fail", "orphan", "ERROR"),
      span("x", "y"),
      span("y", "x", "ERROR"),
      { status: "ERROR" },
      "not a span",
    ];
    expect([...keepFailingSpans(spans, "spans")!].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("marks only the trace's span list", () => {
    expect(keepFailingSpans([span("a", null, "ERROR")], "data")).toBeUndefined();
    expect(keepFailingSpans([span("a", null, "ERROR")], "spans[0].events")).toBeUndefined();
  });
});

describe("traceNarrowing", () => {
  const nothingDropped = { dropped: {}, keptDropped: {}, returned: true };
  const spansDropped = { dropped: { spans: 12 }, keptDropped: {}, returned: true };
  const errorsDropped = { dropped: { spans: 40 }, keptDropped: { spans: 3 }, returned: true };

  it("says the failing spans were kept and points at run_sql for the rest, not at fields", () => {
    for (const fields of [undefined, "skeleton", "core", "core,usage"]) {
      const advice = traceNarrowing(
        { trace_id: "4bf92f35", ...(fields ? { fields } : {}) },
        spansDropped,
      );
      expect(advice).toMatch(
        /^Any span with status ERROR, and each span above it that this trace holds, was kept;/,
      );
      expect(advice).toContain("A lighter fields value cannot shorten the span list");
      expect(advice).toContain(
        "FROM spans WHERE trace_id = '4bf92f35' ORDER BY span_start_time DESC` (latest spans " +
          `first; max_rows is ${SQL_DEFAULT_ROWS} unless raised). For earlier spans, add AND ` +
          "span_start_time < the earliest time already read, before ORDER BY.",
      );
    }
  });

  it("says when even the failing spans did not all fit, and how to find them", () => {
    const advice = traceNarrowing({ trace_id: "t1" }, errorsDropped);
    expect(advice).not.toMatch(/was kept/);
    expect(advice).toMatch(/did not all fit/);
    expect(
      advice.endsWith(
        " To find the failing spans, add AND status = 'ERROR': `SELECT span_id, parent_span_id, " +
          "name, span_kind, status, status_message, error_type, span_start_time, duration_ms " +
          "FROM spans WHERE trace_id = 't1' AND status = 'ERROR' ORDER BY span_start_time DESC`",
      ),
      advice,
    ).toBe(true);
  });

  it("claims no dropped spans when only long values were cut", () => {
    for (const fields of [undefined, "full"]) {
      const advice = traceNarrowing(
        { trace_id: "t1", ...(fields ? { fields } : {}) },
        nothingDropped,
      );
      expect(advice).not.toMatch(/spans that did not fit|dropped spans|was kept/);
    }
    expect(traceNarrowing({ trace_id: "t1" }, nothingDropped)).toMatch(/^No span was dropped/);
  });

  it("says only long values were cut only when no list lost items", () => {
    const advice = traceNarrowing(
      { trace_id: "t1" },
      { ...nothingDropped, dropped: { "spans[0].events": 3 } },
    );
    expect(advice).toBe("No span was dropped; the lists counted in _truncated lost items.");
  });

  it("offers a lighter fields value first when the call asked for content", () => {
    for (const fields of ["io", "Metadata", "full"]) {
      expect(traceNarrowing({ trace_id: "t1", fields }, spansDropped)).toMatch(
        /^Ask for a lighter fields value, or read the spans that did not fit with run_sql/,
      );
      expect(traceNarrowing({ trace_id: "t1", fields }, nothingDropped)).toBe(
        "Ask for a lighter fields value and call again.",
      );
    }
  });

  it("gives only the run_sql query when nothing of the trace could be returned", () => {
    for (const cut of [nothingDropped, spansDropped, errorsDropped]) {
      const advice = traceNarrowing({ trace_id: "t1" }, { ...cut, returned: false });
      expect(advice).toMatch(/^Read the trace's spans with run_sql: `SELECT .* FROM spans WHERE/);
      expect(advice).not.toMatch(/kept|dropped|did not fit|fields/);
    }
  });

  it("still offers a content call a lighter fields value when nothing could be returned", () => {
    const advice = traceNarrowing(
      { trace_id: "t1", fields: "full" },
      { ...nothingDropped, returned: false },
    );
    expect(advice).toMatch(
      /^Ask for a lighter fields value, or read the trace's spans with run_sql: `SELECT .* FROM spans WHERE/,
    );
    expect(advice).not.toMatch(/kept|dropped|did not fit/);
  });

  it("sets each query a model would copy out of the hint apart from the prose", () => {
    // The backend parser refuses anything stuck to the SQL, so each query sits in
    // backticks, and no SELECT appears outside them.
    let statements = 0;
    for (const fields of [undefined, "full"]) {
      for (const cut of [spansDropped, errorsDropped, nothingDropped]) {
        for (const returned of [true, false]) {
          const advice = traceNarrowing(
            { trace_id: "t1", ...(fields ? { fields } : {}) },
            { ...cut, returned },
          );
          const quoted = [...advice.matchAll(/`([^`]*)`/g)].map((match) => match[1]!);
          for (const statement of quoted) {
            statements++;
            expect(statement, advice).toMatch(/^SELECT .* ORDER BY span_start_time DESC$/);
            expect(statement, advice).not.toMatch(/;|--/);
          }
          const prose = advice.replace(/`[^`]*`/g, "");
          expect(prose, advice).not.toMatch(/SELECT|`/);
        }
      }
    }
    expect(statements).toBe(12);
  });

  it("never quotes an id that is not a plain token into the query", () => {
    expect(traceNarrowing({ trace_id: "x' OR '1'='1" }, spansDropped)).toContain(
      "trace_id = '<trace_id>'",
    );
  });

  it("names only columns the SQL schema's spans table has", () => {
    const spansTable = sqlFixture.schema.tables.find((table) => table.name === "spans")!;
    const columns = new Set(spansTable.columns.map((column) => column.name));
    const named = new Set<string>();
    for (const cut of [spansDropped, errorsDropped, { ...nothingDropped, returned: false }]) {
      const advice = traceNarrowing({ trace_id: "t1" }, cut);
      const selects = [...advice.matchAll(/SELECT (.+?) FROM spans/g)];
      expect(selects.length, advice).toBeGreaterThan(0);
      for (const select of selects) {
        select[1]!.split(",").forEach((column) => named.add(column.trim()));
      }
      for (const match of advice.matchAll(/\b(\w+) = '/g)) named.add(match[1]!);
      for (const match of advice.matchAll(/ORDER BY (\w+)/g)) named.add(match[1]!);
      for (const match of advice.matchAll(/AND (\w+) </g)) named.add(match[1]!);
    }
    expect(named.size).toBeGreaterThan(5);
    expect([...named].filter((column) => !columns.has(column))).toEqual([]);
  });
});

describe("dropFields", () => {
  const compactSession = dropFields("traces", ["input", "output", "metadata"]);

  it("drops each trace's content and keeps its summary and the session's", () => {
    const session = {
      session_id: "s1",
      trace_count: 1,
      total_input_tokens: 10,
      traces: [
        {
          trace_id: "t1",
          name: "turn",
          trace_start_time: "2026-06-01T09:00:00Z",
          duration_ms: 5,
          status: "ok",
          input: "in",
          output: "out",
          metadata: { k: 1 },
        },
      ],
    };
    expect(compactSession(session)).toEqual({
      session_id: "s1",
      trace_count: 1,
      total_input_tokens: 10,
      traces: [
        {
          trace_id: "t1",
          name: "turn",
          trace_start_time: "2026-06-01T09:00:00Z",
          duration_ms: 5,
          status: "ok",
        },
      ],
    });
  });

  it("leaves a result without a traces list alone", () => {
    expect(compactSession(null)).toBeNull();
    expect(compactSession({ detail: "x" })).toEqual({ detail: "x" });
  });
});
