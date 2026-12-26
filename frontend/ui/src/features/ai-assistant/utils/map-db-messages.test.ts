import { describe, expect, it } from "vitest";
import { readCardModel } from "../lib/resource-card";
import { mapDbMessages } from "./map-db-messages";

const base = { createTime: "2026-01-01T00:00:00Z" };

describe("mapDbMessages", () => {
  it("maps persisted tool_step rows into the bubble shape the live stream produces", () => {
    // The persister stores a kept result as the structured value the live
    // stream showed (bounded leaf by leaf), and the reloaded bubble renders it
    // the same way.
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t1",
          toolName: "get_traces",
          args: { traceId: "abc" },
          result: { spans: 3 },
          outputBytes: 11,
          isError: false,
        },
      },
    ]);
    expect(msg.role).toBe("tool_step");
    expect(msg.toolStep).toEqual({
      toolCallId: "t1",
      toolName: "get_traces",
      args: { traceId: "abc" },
      result: { spans: 3 },
      outputBytes: 11,
      isError: false,
      status: "done",
    });
  });

  it("rebuilds a card read's row into a step the panel cards again, as it did live", () => {
    // The persister keeps a card read's details alone (no text), so a
    // reloaded chat draws the same card instead of a plain tool line.
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row2",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t2",
          toolName: "get_widget_data",
          args: { widget_id: "w-1" },
          result: {
            details: {
              kind: "widget_read",
              widget: {
                id: "w-1",
                title: "Recent failures",
                type: "trace_feed",
                spec: { limit: 10 },
                status: "skipped",
                error: null,
                dashboard_id: "db1",
                dashboard_name: "Overview",
              },
              window: null,
            },
          },
          outputBytes: 900,
          isError: false,
        },
      },
    ]);
    expect(readCardModel(msg.toolStep!, "p1")).toMatchObject({
      kind: "widget",
      model: { title: "Recent failures", href: "/projects/p1/dashboard/db1" },
    });
  });

  it("keeps a truncated result as text — a cut JSON string is not valid JSON — and passes the flag through", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t1",
          toolName: "get_traces",
          args: {},
          result: '{"spans":[{"span_id":"a"},{"span_… [truncated]',
          truncated: true,
          outputBytes: 90_000,
        },
      },
    ]);
    expect(msg.toolStep?.result).toBe('{"spans":[{"span_id":"a"},{"span_… [truncated]');
    expect(msg.toolStep?.truncated).toBe(true);
    expect(msg.toolStep?.outputBytes).toBe(90_000);
  });

  it("keeps a plain-string result as the string it was", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: { toolCallId: "t1", toolName: "bash", args: {}, result: "total 0\n" },
      },
    ]);
    expect(msg.toolStep?.result).toBe("total 0\n");
  });

  it("passes a withheld result's reason and size through, with no result", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t1",
          toolName: "bash",
          args: { command: "ls" },
          withheld: "not-allowlisted",
          outputBytes: 44,
          isError: false,
        },
      },
    ]);
    expect(msg.toolStep).toMatchObject({ withheld: "not-allowlisted", outputBytes: 44 });
    expect(msg.toolStep?.result).toBeUndefined();
  });

  it("marks a failed tool step with error status", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: { toolCallId: "t1", toolName: "get_traces", args: {}, isError: true },
      },
    ]);
    expect(msg.toolStep?.status).toBe("error");
    expect(msg.toolStep?.isError).toBe(true);
  });

  it("labels a persisted declined step from its proposal_declined details", () => {
    const [skippedMsg, revisedMsg] = mapDbMessages([
      {
        ...base,
        id: "row1",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t1",
          toolName: "create_widget",
          args: {},
          result: { content: [], details: { kind: "proposal_declined", outcome: "skipped" } },
          isError: true,
        },
      },
      {
        ...base,
        id: "row2",
        role: "tool_step",
        content: "",
        metadata: {
          toolCallId: "t2",
          toolName: "create_widget",
          args: {},
          result: {
            content: [],
            details: { kind: "proposal_declined", outcome: "revised", text: "use p95" },
          },
          isError: true,
        },
      },
    ]);
    expect(skippedMsg.toolStep?.skipped).toBe(true);
    expect(skippedMsg.toolStep?.revisedText).toBeUndefined();
    expect(revisedMsg.toolStep?.revisedText).toBe("use p95");
    expect(revisedMsg.toolStep?.skipped).toBeFalsy();
  });

  it("tolerates a tool_step row with missing metadata", () => {
    const [msg] = mapDbMessages([
      { ...base, id: "row1", role: "tool_step", content: "", metadata: null },
    ]);
    expect(msg.toolStep).toEqual({
      toolCallId: "row1",
      toolName: "unknown",
      args: {},
      result: undefined,
      isError: undefined,
      status: "done",
    });
  });

  it("restores thinking from assistant metadata without touching content", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "The answer.",
        metadata: { thinking: "hmm..." },
      },
    ]);
    expect(msg.content).toBe("The answer.");
    expect(msg.thinking).toBe("hmm...");
  });

  it("restores the token/cost footer fields from the persisted usage columns", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "answer",
        inputTokens: 120,
        outputTokens: 45,
        cost: 0.0123,
      },
    ]);
    expect(msg.inputTokens).toBe(120);
    expect(msg.outputTokens).toBe(45);
    expect(msg.costUsd).toBe(0.0123);
  });

  it("leaves footer fields undefined for rows without usage (non-final segments)", () => {
    const [msg] = mapDbMessages([
      { ...base, id: "a1", role: "assistant", content: "segment", inputTokens: null, cost: null },
    ]);
    expect(msg.inputTokens).toBeUndefined();
    expect(msg.costUsd).toBeUndefined();
  });

  it("coerces a Decimal-serialized string cost into a number", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "answer",
        inputTokens: 120,
        outputTokens: 45,
        cost: "0.012300",
      },
    ]);
    expect(msg.costUsd).toBe(0.0123);
  });

  it("restores the cumulative session total from assistant metadata", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "answer",
        inputTokens: 120,
        outputTokens: 45,
        metadata: { totalTokens: 999 },
      },
    ]);
    expect(msg.totalTokens).toBe(999);
  });

  it("folds a content-less usage carrier row into the previous assistant bubble", () => {
    const msgs = mapDbMessages([
      { ...base, id: "u1", role: "user", content: "check the trace" },
      { ...base, id: "a1", role: "assistant", content: "Checking." },
      {
        ...base,
        id: "t1",
        role: "tool_step",
        content: "",
        metadata: { toolCallId: "t1", toolName: "get_traces", args: {} },
      },
      {
        ...base,
        id: "a2",
        role: "assistant",
        content: "",
        inputTokens: 50,
        outputTokens: 10,
        cost: "0.005000",
      },
    ]);
    // no empty bubble — the usage lands on the last text bubble, like live
    expect(msgs.map((m) => m.id)).toEqual(["u1", "a1", "t1"]);
    const bubble = msgs[1];
    expect(bubble.inputTokens).toBe(50);
    expect(bubble.outputTokens).toBe(10);
    expect(bubble.costUsd).toBe(0.005);
  });

  it("never folds a carrier across a run boundary onto an earlier run's bubble", () => {
    const msgs = mapDbMessages([
      { ...base, id: "u1", role: "user", content: "first question" },
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "First answer.",
        inputTokens: 100,
        outputTokens: 40,
        cost: "0.010000",
      },
      { ...base, id: "u2", role: "user", content: "now check the trace" },
      {
        ...base,
        id: "t1",
        role: "tool_step",
        content: "",
        metadata: { toolCallId: "t1", toolName: "get_traces", args: {} },
      },
      { ...base, id: "a2", role: "assistant", content: "", inputTokens: 50, outputTokens: 10 },
    ]);
    // run 1's usage is untouched; run 2's carrier stays its own row
    expect(msgs.map((m) => m.id)).toEqual(["u1", "a1", "u2", "t1", "a2"]);
    expect(msgs[1].inputTokens).toBe(100);
    expect(msgs[1].costUsd).toBe(0.01);
    expect(msgs[4].inputTokens).toBe(50);
  });

  it("keeps a usage carrier row when there is no earlier assistant bubble", () => {
    const msgs = mapDbMessages([
      { ...base, id: "u1", role: "user", content: "go" },
      { ...base, id: "a1", role: "assistant", content: "", inputTokens: 5, outputTokens: 1 },
    ]);
    expect(msgs).toHaveLength(2);
    expect(msgs[1].inputTokens).toBe(5);
  });

  it("passes traceId/traceStatus on assistant rows and spanId on tool_step rows through", () => {
    const out = mapDbMessages([
      {
        id: "t1",
        role: "tool_step",
        content: "",
        createTime: "2026-01-01T00:00:00Z",
        metadata: { toolCallId: "c1", toolName: "bash", args: {}, spanId: "abcdef0123456789" },
      },
      {
        id: "a1",
        role: "assistant",
        content: "done",
        createTime: "2026-01-01T00:00:01Z",
        metadata: { traceId: "f".repeat(32), traceStatus: "available" },
        inputTokens: 1,
        outputTokens: 1,
      },
    ]);
    expect(out[0].toolStep?.spanId).toBe("abcdef0123456789");
    expect(out[1]).toMatchObject({ traceId: "f".repeat(32), traceStatus: "available" });
  });

  it("renders a persisted run error as an error bubble like the live stream", () => {
    const [msg] = mapDbMessages([
      { ...base, id: "a1", role: "assistant", content: "", metadata: { runError: "boom" } },
    ]);
    expect(msg.role).toBe("assistant");
    expect(msg.content).toBe("Error: boom");
  });

  it("appends the run error after partial text the run produced before failing", () => {
    const [msg] = mapDbMessages([
      {
        ...base,
        id: "a1",
        role: "assistant",
        content: "partial answer",
        metadata: { runError: "boom" },
      },
    ]);
    expect(msg.content).toBe("partial answer\n\nError: boom");
  });

  it("never folds a content-less error row into the previous assistant bubble", () => {
    const msgs = mapDbMessages([
      { ...base, id: "u1", role: "user", content: "go" },
      { ...base, id: "a1", role: "assistant", content: "Checking." },
      { ...base, id: "a2", role: "assistant", content: "", metadata: { runError: "boom" } },
    ]);
    expect(msgs.map((m) => m.id)).toEqual(["u1", "a1", "a2"]);
    expect(msgs[1].content).toBe("Checking.");
    expect(msgs[2].content).toBe("Error: boom");
  });

  it("marks the reply of a turn the user stopped", () => {
    const [msg] = mapDbMessages([
      { ...base, id: "a1", role: "assistant", content: "partial", metadata: { stopped: true } },
    ]);
    expect(msg).toMatchObject({ content: "partial", stopped: true });
  });

  it("maps plain user/assistant rows and preserves order", () => {
    const msgs = mapDbMessages([
      { ...base, id: "u1", role: "user", content: "hi" },
      { ...base, id: "a1", role: "assistant", content: "hello" },
    ]);
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "hi"],
      ["assistant", "hello"],
    ]);
    expect(msgs[0].timestamp).toBe("2026-01-01T00:00:00Z");
  });
});
