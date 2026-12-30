import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "@traceroot-ai/tools";
import { TOOLS } from "../server.js";
import { dropFields, withholdTraceContent } from "../trace-content.js";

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

  it("drops input and output from list_sessions rows via the registered server tool", async () => {
    const listSessions = TOOLS.find((t) => t.name === "list_sessions");
    if (!listSessions) throw new Error("list_sessions tool not registered");

    const sessions = {
      data: [
        {
          session_id: "session-001",
          trace_count: 2,
          duration_ms: 3600000,
          total_cost: 0.0133,
          total_input_tokens: 1390,
          total_output_tokens: 380,
          user_ids: ["user-1"],
          input: "a".repeat(5000),
          output: "b".repeat(5000),
        },
      ],
      meta: { limit: 50, page: 1, total: 1 },
    };
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(sessions), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new ApiClient({ baseUrl: "https://api.test", headers: {}, fetchImpl });
    const result = await listSessions.execute({}, { client });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      data: [
        {
          session_id: "session-001",
          trace_count: 2,
          duration_ms: 3600000,
          total_cost: 0.0133,
          total_input_tokens: 1390,
          total_output_tokens: 380,
          user_ids: ["user-1"],
        },
      ],
      meta: { limit: 50, page: 1, total: 1 },
    });
  });
});
