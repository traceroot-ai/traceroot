import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { publicErrorMessage } from "@traceroot/core/public-error";
import { StreamPersister } from "../stream-persister.js";
import type { TokenUsageData } from "../session.js";

const textDelta = (delta: string): AgentEvent =>
  ({
    type: "message_update",
    message: {} as never,
    assistantMessageEvent: { type: "text_delta", delta } as never,
  }) as AgentEvent;

const thinkingDelta = (delta: string): AgentEvent =>
  ({
    type: "message_update",
    message: {} as never,
    assistantMessageEvent: { type: "thinking_delta", delta } as never,
  }) as AgentEvent;

const toolStart = (
  id: string,
  args: Record<string, unknown> = {},
  toolName = "create_dashboard",
): AgentEvent => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName,
  args,
});

const toolEnd = (
  id: string,
  result: unknown = "ok",
  isError = false,
  toolName = "create_dashboard",
): AgentEvent => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName,
  result,
  isError,
});

const USAGE: TokenUsageData = {
  model: "test-model",
  provider: "test-provider",
  isByok: false,
  inputTokens: 10,
  outputTokens: 20,
  cost: 0.05,
};

type AppendCall = {
  role: string;
  content: string;
  metadata?: Record<string, unknown>;
  tokenUsage?: TokenUsageData;
};

function makePersister() {
  const calls: AppendCall[] = [];
  const append = vi.fn(
    async (
      role: string,
      content: string,
      metadata?: Record<string, unknown>,
      tokenUsage?: TokenUsageData,
    ) => {
      calls.push({ role, content, metadata, tokenUsage });
    },
  );
  return { persister: new StreamPersister(append), calls, append };
}

describe("StreamPersister", () => {
  it("stamps spanId on tool_step rows from the run's tool span map", async () => {
    const calls: AppendCall[] = [];
    const ids = new Map([["1", "abcdef0123456789"]]);
    const p = new StreamPersister(
      async (role, content, metadata) => {
        calls.push({ role, content, metadata });
      },
      { toolSpanIds: () => ids },
    );
    p.onEvent(toolStart("1"));
    p.onEvent(toolEnd("1"));
    await p.finish();
    expect(calls[0].metadata?.spanId).toBe("abcdef0123456789");
  });

  it("writes traceId and traceStatus on the final text segment", async () => {
    const calls: AppendCall[] = [];
    const p = new StreamPersister(async (role, content, metadata) => {
      calls.push({ role, content, metadata });
    });
    p.onEvent(textDelta("done"));
    await p.finish(USAGE, { traceId: "f".repeat(32), status: "available" });
    const last = calls.at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.metadata).toMatchObject({ traceId: "f".repeat(32), traceStatus: "available" });
  });

  it("remembers the final assistant row's id, so a deferred trace status can be stamped on it", async () => {
    let n = 0;
    const p = new StreamPersister(async (role) => ({ id: `${role}-${++n}` }));
    expect(p.finalSegmentId()).toBeUndefined();
    p.onEvent(textDelta("a"));
    p.onEvent(toolStart("call-1", "bash", { cmd: "ls" }));
    p.onEvent(toolEnd("call-1", "bash", "ok"));
    p.onEvent(textDelta("b"));
    await p.finish(USAGE, { traceId: "f".repeat(32), status: "pending" });
    // Rows: assistant-1, tool_step-2, assistant-3 — the last assistant one wins.
    expect(p.finalSegmentId()).toBe("assistant-3");
  });

  it("persists a text-only run as a single assistant row carrying the usage", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("Hello"));
    persister.onEvent(textDelta(" world"));
    await persister.finish(USAGE);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      role: "assistant",
      content: "Hello world",
      tokenUsage: USAGE,
    });
  });

  it("flushes text segments at tool boundaries so interleaving survives", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("Let me check."));
    persister.onEvent(toolStart("t1", { traceId: "abc" }));
    persister.onEvent(toolEnd("t1", { spans: 3 }));
    persister.onEvent(textDelta("Found it."));
    await persister.finish(USAGE);

    expect(calls.map((c) => c.role)).toEqual(["assistant", "tool_step", "assistant"]);
    expect(calls[0].content).toBe("Let me check.");
    expect(calls[0].tokenUsage).toBeUndefined();
    expect(calls[2].content).toBe("Found it.");
    // usage lands on the final segment only
    expect(calls[2].tokenUsage).toEqual(USAGE);
  });

  it("records tool args from start and result from end in metadata", async () => {
    const { persister, calls } = makePersister();
    // download_traces is capture-policy-allowlisted, so its result is kept
    // (redacted, bounded, structured) rather than withheld.
    persister.onEvent(toolStart("t1", { query: "errors" }, "download_traces"));
    persister.onEvent(toolEnd("t1", { rows: [] }, true, "download_traces"));
    await persister.finish();

    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe("tool_step");
    expect(calls[0].metadata).toMatchObject({
      toolCallId: "t1",
      toolName: "download_traces",
      args: { query: "errors" },
      result: { rows: [] },
      outputBytes: 11,
      isError: true,
    });
  });

  it("keeps thinking out of content and stores it in metadata", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(thinkingDelta("hmm..."));
    persister.onEvent(textDelta("The answer."));
    await persister.finish();

    expect(calls).toHaveLength(1);
    expect(calls[0].content).toBe("The answer.");
    expect(calls[0].metadata).toEqual({ thinking: "hmm..." });
  });

  it("persists nothing for a run that produced neither output nor usage", async () => {
    const { persister, calls } = makePersister();
    await persister.finish();
    expect(calls).toHaveLength(0);
  });

  it("persists a usage-carrying row for a run that ends at a tool boundary", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("Checking."));
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    await persister.finish(USAGE);

    // no trailing text, but the run's usage must still land so it is billed
    expect(calls.map((c) => c.role)).toEqual(["assistant", "tool_step", "assistant"]);
    expect(calls[2]).toMatchObject({ content: "", tokenUsage: USAGE });
  });

  it("with tracing disabled (no trace argument), a tool-only turn writes exactly the rows PR #1961 wrote — no extra row", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    await persister.finish(USAGE, undefined);

    // Same shape PR #1961 wrote: a usage-carrying assistant row plus the
    // tool_step, and nothing more. A disabled-tracing outcome must never add
    // a third row beyond what main writes today (Global Constraint).
    expect(calls.map((c) => c.role)).toEqual(["tool_step", "assistant"]);
    expect(calls[1]).toMatchObject({ content: "", tokenUsage: USAGE });
    expect(calls[1].metadata).toBeUndefined();
  });

  it("with a trace outcome and no usage, a tool-only turn gains exactly one assistant row carrying the trace metadata", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    await persister.finish(undefined, { traceId: "f".repeat(32), status: "available" });

    expect(calls.map((c) => c.role)).toEqual(["tool_step", "assistant"]);
    expect(calls[1]).toMatchObject({ content: "" });
    expect(calls[1].metadata).toEqual({ traceId: "f".repeat(32), traceStatus: "available" });
  });

  it("stores the cumulative session total in the final segment's metadata", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("Done."));
    await persister.finish({ ...USAGE, totalTokens: 1234 });

    expect(calls).toHaveLength(1);
    expect(calls[0].metadata).toEqual({ totalTokens: 1234 });
  });

  it("serializes DB writes: a later row is not inserted until the earlier one lands", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let call = 0;
    const append = vi.fn(async (role: string) => {
      call += 1;
      if (call === 1) {
        order.push(`start:${role}`);
        await gate;
        order.push(`end:${role}`);
      } else {
        order.push(`start:${role}`);
        order.push(`end:${role}`);
      }
    });
    const persister = new StreamPersister(append);

    persister.onEvent(textDelta("segment"));
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    const done = persister.finish();

    // drain the microtask queue so an (incorrectly) fire-and-forget second
    // insert would have started — deterministic, no wall-clock dependency
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(order).toEqual(["start:assistant"]);

    releaseFirst();
    await done;
    expect(order).toEqual(["start:assistant", "end:assistant", "start:tool_step", "end:tool_step"]);
  });

  it("persists parallel tool rows in start order even when they end out of order", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1", { first: true }));
    persister.onEvent(toolStart("t2", { second: true }));
    // parallel execution: t2 completes before t1
    persister.onEvent(toolEnd("t2", "t2 result"));
    persister.onEvent(toolEnd("t1", "t1 result"));
    await persister.finish();

    expect(calls.map((c) => c.role)).toEqual(["tool_step", "tool_step"]);
    expect(calls.map((c) => c.metadata?.toolCallId)).toEqual(["t1", "t2"]);
    expect(calls[0].metadata).toMatchObject({ args: { first: true }, result: "t1 result" });
    expect(calls[1].metadata).toMatchObject({ args: { second: true }, result: "t2 result" });
  });

  it("still flushes completed tool rows in start order when an earlier tool never ends", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolStart("t2"));
    persister.onEvent(toolStart("t3"));
    // the run dies while t1 is still executing; t3 then t2 completed
    persister.onEvent(toolEnd("t3"));
    persister.onEvent(toolEnd("t2"));
    await persister.finish();

    expect(calls.map((c) => c.metadata?.toolCallId)).toEqual(["t2", "t3"]);
  });

  it("persists a message_end error as a runError marker on the final segment", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("partial answer"));
    persister.onEvent({
      type: "message_end",
      message: { stopReason: "error", errorMessage: "boom" },
    } as unknown as AgentEvent);
    await persister.finish(USAGE);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      role: "assistant",
      content: "partial answer",
      metadata: { runError: "boom" },
      tokenUsage: USAGE,
    });
  });

  it("persists a model error as the same public message the run's error frame carries", async () => {
    // A reload shows the stored text verbatim, so it must be the sanitised
    // first line, not the multi-line provider text the model call returned.
    const raw = "401 invalid x-api-key\n    at fetchAnthropic (anthropic.js:558:15)";
    const { persister, calls } = makePersister();
    persister.onEvent({
      type: "message_end",
      message: { stopReason: "error", errorMessage: raw },
    } as unknown as AgentEvent);
    await persister.finish();

    expect(calls[0].metadata).toEqual({ runError: publicErrorMessage(new Error(raw)) });
    expect(calls[0].metadata).toEqual({ runError: "401 invalid x-api-key" });
  });

  it("persists a run-level error recorded via recordError as its public message", async () => {
    const { persister, calls } = makePersister();
    persister.recordError("connect ECONNREFUSED 10.0.0.5:5432\n    at TCPConnectWrap");
    await persister.finish();

    expect(calls[0].metadata).toEqual({ runError: "connect ECONNREFUSED 10.0.0.5:5432" });
  });

  it("persists a run-level error recorded via recordError even with no other output", async () => {
    const { persister, calls } = makePersister();
    persister.recordError("model exploded");
    await persister.finish();

    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe("assistant");
    expect(calls[0].content).toBe("");
    expect(calls[0].metadata).toEqual({ runError: "model exploded" });
  });

  it("keeps the error marker but drops the usage of a run that consumed nothing", async () => {
    // A run that fails on its first provider request (bad key, 401/429)
    // reports a model with zero tokens; persisting that usage would meter a
    // run the user never got. The marker still lands so reload shows the
    // failure, but with no usage so metering ignores the row.
    const { persister, calls } = makePersister();
    persister.onEvent({
      type: "message_end",
      message: { stopReason: "error", errorMessage: "401 invalid api key" },
    } as unknown as AgentEvent);
    await persister.finish({ ...USAGE, inputTokens: 0, outputTokens: 0, cost: 0 });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      role: "assistant",
      content: "",
      metadata: { runError: "401 invalid api key" },
    });
    expect(calls[0].tokenUsage).toBeUndefined();
  });

  it("persists nothing for a run that produced no output and consumed no tokens", async () => {
    const { persister, calls } = makePersister();
    await persister.finish({ ...USAGE, inputTokens: 0, outputTokens: 0, cost: 0 });
    expect(calls).toHaveLength(0);
  });

  it("keeps a run billable when it reported a cost but no tokens", async () => {
    // Cached-read-only turns and providers that price without reporting a
    // token split still cost money: a positive cost is consumption, and
    // dropping the usage would meter the run at nothing.
    const { persister, calls } = makePersister();
    const usage = { ...USAGE, inputTokens: 0, outputTokens: 0, cost: 0.004 };
    await persister.finish(usage);

    expect(calls).toHaveLength(1);
    expect(calls[0].tokenUsage).toEqual(usage);
  });

  it("keeps an errored run billable when it consumed tokens before failing", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    persister.recordError("model exploded");
    await persister.finish(USAGE);

    expect(calls.map((c) => c.role)).toEqual(["tool_step", "assistant"]);
    expect(calls[1]).toMatchObject({ metadata: { runError: "model exploded" }, tokenUsage: USAGE });
  });

  it("keeps a zero-token run billable when it still produced text (provider omitted usage)", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("An answer."));
    const usage = { ...USAGE, inputTokens: 0, outputTokens: 0, cost: 0 };
    await persister.finish(usage);

    expect(calls).toHaveLength(1);
    expect(calls[0].tokenUsage).toEqual(usage);
  });

  it("keeps the first recorded error when message_end and onError both report", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent({
      type: "message_end",
      message: { stopReason: "error", errorMessage: "specific API error" },
    } as unknown as AgentEvent);
    persister.recordError("run failed");
    await persister.finish();

    expect(calls[0].metadata).toEqual({ runError: "specific API error" });
  });

  it("does not attach runError to rows of a run that succeeded", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(textDelta("fine"));
    persister.onEvent({
      type: "message_end",
      message: { stopReason: "stop" },
    } as unknown as AgentEvent);
    await persister.finish(USAGE);

    expect(calls).toHaveLength(1);
    expect(calls[0].metadata).toBeUndefined();
  });

  it("bounds oversized tool args and result values, keeping their small siblings", async () => {
    const big = "x".repeat(10 * 1024);
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1", { query: big, small: "kept" }));
    persister.onEvent(
      toolEnd("t1", {
        content: big,
        details: { resourceType: "dashboard", resourceId: "d1" },
      }),
    );
    await persister.finish();

    expect(calls).toHaveLength(1);
    const md = calls[0].metadata as {
      args: { query: unknown; small: unknown };
      result: { content: unknown; details: unknown };
    };
    // the oversized string is cut (byte-safe, marker at the end) and the row says so
    expect(typeof md.args.query).toBe("string");
    expect((md.args.query as string).length).toBeLessThan(10 * 1024);
    expect((md.args.query as string).endsWith("…")).toBe(true);
    expect(calls[0].metadata).toMatchObject({ truncated: true, outputBytes: expect.any(Number) });
    // sibling small values survive untouched
    expect(md.args.small).toBe("kept");
    // result: the large content is capped, the small structured details are not
    expect(typeof md.result.content).toBe("string");
    expect((md.result.content as string).length).toBeLessThan(10 * 1024);
    expect(md.result.details).toEqual({ resourceType: "dashboard", resourceId: "d1" });
  });

  it("keeps a card read's details for reload, dropping the text and reporting the real size", async () => {
    const text = "Dashboard: d1 | Overview\n" + "row\n".repeat(500);
    const details = { kind: "dashboard_read", dashboard: { id: "d1", name: "Overview" } };
    const result = { content: [{ type: "text", text }], details };
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1", { dashboard_id: "d1" }, "get_dashboard_data"));
    persister.onEvent(toolEnd("t1", result, false, "get_dashboard_data"));
    await persister.finish();

    expect(calls[0].metadata).toMatchObject({
      toolName: "get_dashboard_data",
      result: { details },
    });
    const md = calls[0].metadata as { result: Record<string, unknown>; outputBytes: number };
    expect(md.result).not.toHaveProperty("content");
    expect(md).not.toHaveProperty("withheld");
    expect(md.outputBytes).toBe(Buffer.byteLength(JSON.stringify(result), "utf8"));
  });

  it("still withholds a read's output when it carries no card details", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1", {}, "list_detectors"));
    persister.onEvent(
      toolEnd("t1", { content: [{ type: "text", text: "2 detectors" }] }, false, "list_detectors"),
    );
    await persister.finish();

    expect(calls[0].metadata).toMatchObject({ withheld: "not-allowlisted" });
    expect(calls[0].metadata).not.toHaveProperty("result");
  });

  it("leaves small args and results exactly as captured (no marker under the cap)", async () => {
    const { persister, calls } = makePersister();
    persister.onEvent(toolStart("t1", { query: "errors" }));
    persister.onEvent(toolEnd("t1", { details: { resourceId: "d1" } }));
    await persister.finish();

    expect(calls[0].metadata).toMatchObject({
      args: { query: "errors" },
      result: { details: { resourceId: "d1" } },
    });
  });

  it("keeps persisting later rows when an earlier insert fails", async () => {
    const calls: string[] = [];
    let call = 0;
    const append = vi.fn(async (role: string) => {
      call += 1;
      if (call === 1) throw new Error("db down");
      calls.push(role);
    });
    const persister = new StreamPersister(append);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    persister.onEvent(textDelta("lost segment"));
    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    await persister.finish();

    expect(calls).toEqual(["tool_step"]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("resolves with no usage when the final row's insert fails, after the earlier rows land", async () => {
    // finish's usage is what the final row stores; a row that never landed stores none.
    const landed: string[] = [];
    const append = vi.fn(
      async (
        role: string,
        _content: string,
        _metadata?: Record<string, unknown>,
        tokenUsage?: TokenUsageData,
      ) => {
        if (tokenUsage) throw new Error("db down");
        landed.push(role);
      },
    );
    const persister = new StreamPersister(append);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    const stored = await persister.finish(USAGE);

    expect(stored).toBeUndefined();
    expect(landed).toEqual(["tool_step"]);
    errorSpy.mockRestore();
  });

  it("resolves with the stored usage when only an earlier insert failed", async () => {
    const landed: string[] = [];
    let call = 0;
    const append = vi.fn(async (role: string) => {
      call += 1;
      if (call === 1) throw new Error("db down");
      landed.push(role);
    });
    const persister = new StreamPersister(append);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    persister.onEvent(toolStart("t1"));
    persister.onEvent(toolEnd("t1"));
    persister.onEvent(textDelta("Done."));
    const stored = await persister.finish(USAGE);

    expect(landed).toEqual(["assistant"]);
    expect(stored).toEqual(USAGE);
    expect(append).toHaveBeenLastCalledWith("assistant", "Done.", undefined, stored);
    errorSpy.mockRestore();
  });

  it("withholds bash output but keeps its size; keeps download_traces output", async () => {
    const calls: AppendCall[] = [];
    const p = new StreamPersister(async (role, content, metadata) => {
      calls.push({ role, content, metadata });
    });
    p.onEvent({
      type: "tool_execution_start",
      toolCallId: "1",
      toolName: "bash",
      args: { command: "cat secrets" },
    });
    p.onEvent({
      type: "tool_execution_end",
      toolCallId: "1",
      toolName: "bash",
      result: "ghp_" + "x".repeat(40),
      isError: false,
    });
    p.onEvent({
      type: "tool_execution_start",
      toolCallId: "2",
      toolName: "download_traces",
      args: {},
    });
    p.onEvent({
      type: "tool_execution_end",
      toolCallId: "2",
      toolName: "download_traces",
      result: '{"spans":[]}',
      isError: false,
    });
    await p.finish();
    const bash = calls.find((c) => c.metadata?.toolName === "bash")!.metadata!;
    expect(bash.result).toBeUndefined();
    expect(bash.outputBytes).toBe(44);
    expect(bash.withheld).toBe("not-allowlisted");
    const dl = calls.find((c) => c.metadata?.toolName === "download_traces")!.metadata!;
    expect(dl.result).toBe('{"spans":[]}');
  });

  it("charges captured bytes to an explicit budget when one is passed", async () => {
    // The persister charges whatever accumulator it's given — index.ts hands
    // it its OWN fresh one (deliberately not the span's currentCaptureState()
    // — see capture-budget-independence.test.ts), but the option itself is
    // just "charge this state", tested here directly.
    // Room for exactly the empty args object (2 bytes: `{}`) plus the six
    // result bytes, so the charge lands on the run cap.
    const state = { spentBytes: 262_144 - 8 };
    const p = new StreamPersister(async () => {}, { state });
    p.onEvent(toolStart("1", {}, "download_traces"));
    p.onEvent(toolEnd("1", "abcdef", false, "download_traces"));
    await p.finish();
    expect(state.spentBytes).toBe(262_144);
  });

  it("keeps a budget of its own by default", async () => {
    const calls: AppendCall[] = [];
    const p = new StreamPersister(async (role, content, metadata) => {
      calls.push({ role, content, metadata });
    });
    p.onEvent(toolStart("1", {}, "download_traces"));
    p.onEvent(toolEnd("1", "abcdef", false, "download_traces"));
    await p.finish();
    expect(calls[0].metadata).toMatchObject({ result: "abcdef", outputBytes: 6 });
  });
});
