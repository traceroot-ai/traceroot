import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { runAgent, type AgentEventHandler } from "../agent.js";
import {
  CLIENT_DISCONNECTED_SKIP_REASON,
  PARKED_HEARTBEAT_MS,
  PendingDecisions,
  RUN_ENDED_SKIP_REASON,
  RUN_ERROR_SKIP_REASON,
} from "../pending-decisions.js";
import {
  claimRun,
  NO_REASON_ERROR,
  releaseRun,
  runAgentStream,
  waitForRunToSettle,
  type AgentRunStream,
} from "../run-stream.js";
import { CONFIRMATION_UNAVAILABLE_REASON, createWritePolicyHook } from "../tools/write-policy.js";
import {
  isSessionDeleted,
  markSessionDeleted,
  clearSessionDeleted,
} from "../executors/deleted-session-fence.js";

const ATTRIBUTION = { turnKind: "chat" as const };

vi.mock("../agent.js", () => ({
  runAgent: vi.fn(),
}));

// The catalogue price of a call the stream reported at 0; a positive streamed
// cost is kept, as priceReportedCall does.
const pricing = vi.hoisted(() => ({ catalogueCost: 0 }));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  priceReportedCall: async (_model: string, call: { cost: number }) =>
    call.cost > 0 ? call.cost : pricing.catalogueCost,
}));

const mockedRunAgent = vi.mocked(runAgent);

const CONFIRM_ENTRY = {
  name: "create_detector",
  policy: { approvalClass: "confirm", minRole: "MEMBER", tenancy: "project" },
} as const;

interface FakeStream extends AgentRunStream {
  events: Array<{ event?: string; data: string }>;
  raw: string[];
  triggerAbort: () => void;
}

function fakeStream(): FakeStream {
  const events: Array<{ event?: string; data: string }> = [];
  const raw: string[] = [];
  const abortCallbacks: Array<() => void | Promise<void>> = [];
  return {
    events,
    raw,
    writeSSE: async (message: { event?: string; data: string }) => {
      events.push(message);
    },
    write: async (input: string) => {
      raw.push(input);
    },
    onAbort: (cb: () => void | Promise<void>) => {
      abortCallbacks.push(cb);
    },
    triggerAbort: () => {
      for (const cb of abortCallbacks) void cb();
    },
  };
}

function options(sessionId: string, decisions: PendingDecisions) {
  return {
    agent: {} as never,
    message: "make a detector",
    sessionId,
    channelUserId: "u1",
    isByok: false,
    sessionManager: { appendMessage: vi.fn(async () => ({}) as never) },
    attribution: ATTRIBUTION,
    decisions,
  };
}

function park(decisions: PendingDecisions, sessionId: string) {
  return decisions.park({
    sessionId,
    toolCallId: "tc-1",
    toolName: "create_detector",
    args: {},
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("runAgentStream", () => {
  it("passes the route's trusted automatic attribution to the runner", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler) => handler.onDone());
    const opts = {
      ...options("automatic-source", decisions),
      channelUserId: "",
      attribution: { turnKind: "rca_execution" as const },
    };
    await runAgentStream(fakeStream(), opts);
    expect(mockedRunAgent).toHaveBeenCalledWith(
      opts.agent,
      opts.message,
      expect.any(Object),
      "rca_execution",
    );
  });

  it("releases the run claim even when the terminal flush throws", async () => {
    // resolve() is what lets the caller's finally release the claim. If a
    // throw in the done handler skipped it, this session would sit in
    // activeRuns forever and every later prompt on it would 409.
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onDone();
    });
    const stream = fakeStream();
    stream.writeSSE = async (message: { event?: string; data: string }) => {
      if (message.event === "done") throw new Error("client vanished mid-flush");
      stream.events.push(message);
    };

    expect(claimRun("rs-throw")).toBe(true);
    await runAgentStream(stream, options("rs-throw", decisions));

    // Claim released: the next prompt on this session can run.
    expect(claimRun("rs-throw")).toBe(true);
    releaseRun("rs-throw");
  });

  it("releases the run claim even when the error path's persist throws", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onError(new Error("model refused"));
    });
    const stream = fakeStream();
    stream.writeSSE = async (message: { event?: string; data: string }) => {
      if (message.event === "error") throw new Error("client vanished mid-flush");
      stream.events.push(message);
    };

    expect(claimRun("rs-throw-err")).toBe(true);
    await runAgentStream(stream, options("rs-throw-err", decisions));

    expect(claimRun("rs-throw-err")).toBe(true);
    releaseRun("rs-throw-err");
  });

  it("forwards agent events and the done event over SSE (existing stream contract)", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({ type: "message_start" } as AgentEvent);
      handler.onEvent({ type: "message_update" } as AgentEvent);
      handler.onEvent({ type: "message_update" } as AgentEvent);
      handler.onEvent({
        type: "message_end",
        message: { model: "m1", stopReason: "error", errorMessage: "boom" },
      } as unknown as AgentEvent);
      handler.onDone();
    });

    const stream = fakeStream();
    await runAgentStream(stream, options("rs-1", decisions));

    expect(stream.events.map((e) => e.event)).toEqual([
      "message_start",
      "message_update",
      "message_update",
      "message_end",
      "done",
    ]);
  });

  it("registers an attended confirmation channel for the run and removes it after", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      const channel = decisions.channelFor("rs-2");
      expect(channel?.userId).toBe("u1");
      channel?.emit({
        type: "confirmation_pending",
        decisionId: "d1",
        toolCallId: "tc-1",
        toolName: "create_detector",
        args: { a: 1 },
      });
      handler.onDone();
    });

    const stream = fakeStream();
    await runAgentStream(stream, options("rs-2", decisions));

    expect(decisions.channelFor("rs-2")).toBeUndefined();
    const pendingEvent = stream.events.find((e) => e.event === "confirmation_pending");
    expect(pendingEvent).toBeDefined();
    expect(JSON.parse(pendingEvent!.data)).toEqual({
      type: "confirmation_pending",
      decisionId: "d1",
      toolCallId: "tc-1",
      toolName: "create_detector",
      args: { a: 1 },
    });
  });

  it("release path: a run error resolves parked decisions as skip", async () => {
    const decisions = new PendingDecisions();
    let outcome: Promise<unknown> | undefined;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      outcome = park(decisions, "rs-3").outcome;
      handler.onError(new Error("model exploded"));
    });

    const stream = fakeStream();
    const opts = options("rs-3", decisions);
    await runAgentStream(stream, opts);

    await expect(outcome).resolves.toEqual({ action: "skip", reason: RUN_ERROR_SKIP_REASON });
    expect(decisions.pendingCount()).toBe(0);
    expect(stream.events.some((e) => e.event === "error")).toBe(true);
    // the failure is durable: the persisted final segment carries the error
    expect(opts.sessionManager.appendMessage).toHaveBeenCalledWith(
      "assistant",
      "",
      ATTRIBUTION,
      expect.objectContaining({ runError: "model exploded" }),
      undefined,
    );
  });

  it("release path: run completion resolves decisions still parked somehow", async () => {
    const decisions = new PendingDecisions();
    let outcome: Promise<unknown> | undefined;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      outcome = park(decisions, "rs-4").outcome;
      handler.onDone();
    });

    await runAgentStream(fakeStream(), options("rs-4", decisions));

    await expect(outcome).resolves.toEqual({ action: "skip", reason: RUN_ENDED_SKIP_REASON });
    expect(decisions.pendingCount()).toBe(0);
  });

  it("release path: a client disconnect (stream abort) resolves parked decisions as skip", async () => {
    const decisions = new PendingDecisions();
    let handlerRef: AgentEventHandler | undefined;
    let outcome: Promise<unknown> | undefined;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handlerRef = handler;
      outcome = park(decisions, "rs-5").outcome;
    });

    const stream = fakeStream();
    const running = runAgentStream(stream, options("rs-5", decisions));

    stream.triggerAbort();
    await expect(outcome).resolves.toEqual({
      action: "skip",
      reason: CLIENT_DISCONNECTED_SKIP_REASON,
    });
    expect(decisions.pendingCount()).toBe(0);

    // The unblocked turn runs to completion and the stream promise settles.
    handlerRef!.onDone();
    await running;
  });

  it("release path: a client disconnect tears down the channel so later confirms fail closed", async () => {
    // The turn keeps running after the browser goes away; a confirm-class
    // call proposed later must not park against the dead stream for the full
    // decision timeout — with no channel, the hook blocks immediately.
    const decisions = new PendingDecisions();
    const hook = createWritePolicyHook([CONFIRM_ENTRY], { sessionId: "rs-10", decisions });
    let handlerRef: AgentEventHandler | undefined;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handlerRef = handler;
    });

    const stream = fakeStream();
    const running = runAgentStream(stream, options("rs-10", decisions));
    expect(decisions.channelFor("rs-10")).toBeDefined();

    stream.triggerAbort();
    expect(decisions.channelFor("rs-10")).toBeUndefined();
    await expect(
      hook({
        toolCall: { type: "toolCall", id: "tc-late", name: "create_detector", arguments: {} },
        args: {},
      } as never),
    ).resolves.toEqual({ block: true, reason: CONFIRMATION_UNAVAILABLE_REASON });
    expect(decisions.pendingCount("rs-10")).toBe(0);

    handlerRef!.onDone();
    await running;
  });

  it("releases the session's run claim once the run settles", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onDone();
    });
    expect(claimRun("rs-11")).toBe(true);

    await runAgentStream(fakeStream(), options("rs-11", decisions));

    expect(claimRun("rs-11")).toBe(true);
    releaseRun("rs-11");
  });

  it("stamps proposal_declined details onto a declined call's tool result", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      const { decisionId, outcome } = park(decisions, "rs-7");
      decisions.decide(decisionId, "rs-7", { action: "revise", text: "use p95" });
      await outcome;
      // What the loop emits for a blocked call: error result, empty details.
      handler.onEvent({
        type: "tool_execution_start",
        toolCallId: "tc-1",
        toolName: "create_detector",
        args: {},
      } as unknown as AgentEvent);
      handler.onEvent({
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "create_detector",
        result: { content: [{ type: "text", text: "declined" }], details: {} },
        isError: true,
      } as unknown as AgentEvent);
      handler.onDone();
    });

    const stream = fakeStream();
    const opts = options("rs-7", decisions);
    await runAgentStream(stream, opts);

    const declinedDetails = { kind: "proposal_declined", outcome: "revised", text: "use p95" };
    const end = stream.events.find((e) => e.event === "tool_execution_end");
    expect(JSON.parse(end!.data).result.details).toEqual(declinedDetails);
    // The persisted row carries the same details, so reloaded history can
    // label the outcome without inference.
    expect(opts.sessionManager.appendMessage).toHaveBeenCalledWith(
      "tool_step",
      "",
      ATTRIBUTION,
      expect.objectContaining({
        result: expect.objectContaining({ details: declinedDetails }),
        isError: true,
      }),
      undefined,
    );
  });

  it("leaves an ordinary tool result's details untouched", async () => {
    const decisions = new PendingDecisions();
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({
        type: "tool_execution_end",
        toolCallId: "tc-9",
        toolName: "list_traces",
        result: { content: [{ type: "text", text: "ok" }], details: { rows: 3 } },
        isError: false,
      } as unknown as AgentEvent);
      handler.onDone();
    });

    const stream = fakeStream();
    await runAgentStream(stream, options("rs-8", decisions));

    const end = stream.events.find((e) => e.event === "tool_execution_end");
    expect(JSON.parse(end!.data).result.details).toEqual({ rows: 3 });
  });

  it("sends heartbeat comments through the stream while a decision is parked", async () => {
    vi.useFakeTimers();
    const decisions = new PendingDecisions();
    let handlerRef: AgentEventHandler | undefined;
    let decisionId: string | undefined;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handlerRef = handler;
      decisionId = park(decisions, "rs-6").decisionId;
    });

    const stream = fakeStream();
    const running = runAgentStream(stream, options("rs-6", decisions));

    await vi.advanceTimersByTimeAsync(PARKED_HEARTBEAT_MS * 2);
    expect(stream.raw.filter((line) => line.startsWith(":")).length).toBe(2);

    decisions.decide(decisionId!, "rs-6", { action: "create" });
    handlerRef!.onDone();
    await running;
  });
});

describe("waitForRunToSettle", () => {
  it("reports settled at once when no run is in flight", async () => {
    await expect(waitForRunToSettle("settle-idle", 50)).resolves.toBe(true);
  });

  it("resolves as soon as the run releases its claim", async () => {
    expect(claimRun("settle-release")).toBe(true);
    // A generous timeout, so only the release can be what resolves this.
    const settled = waitForRunToSettle("settle-release", 60_000);
    releaseRun("settle-release");

    await expect(settled).resolves.toBe(true);
  });

  it("resolves on its own timeout when the run never settles", async () => {
    // The session row is already deleted by the time teardown waits here, so
    // a run that never releases its claim must not hang the DELETE request
    // forever. The wait buys the executor teardown a quiet moment; it does
    // not promise one.
    expect(claimRun("settle-stuck")).toBe(true);

    // Reported as NOT settled: the caller has to know the run outlived the
    // wait, because the deleted-session fence must stay up while it does.
    await expect(waitForRunToSettle("settle-stuck", 5)).resolves.toBe(false);

    // The claim is untouched by the timeout — only the wait gave up.
    expect(claimRun("settle-stuck")).toBe(false);
    releaseRun("settle-stuck");
  });

  it("drops the deleted-session fence when the run finally settles", () => {
    // The teardown that timed out could not clear the mark — the run was still
    // live. The run clears its own on the way out, so a mark cannot outlive it.
    claimRun("settle-fenced");
    markSessionDeleted("settle-fenced");
    expect(isSessionDeleted("settle-fenced")).toBe(true);

    releaseRun("settle-fenced");

    expect(isSessionDeleted("settle-fenced")).toBe(false);
  });

  it("holds the fence for a run that outlived the wait", async () => {
    claimRun("settle-fenced-stuck");
    markSessionDeleted("settle-fenced-stuck");

    await expect(waitForRunToSettle("settle-fenced-stuck", 5)).resolves.toBe(false);

    // Still fenced: the run is live, and its next sandbox call must not create
    // a container nothing tracks.
    expect(isSessionDeleted("settle-fenced-stuck")).toBe(true);
    releaseRun("settle-fenced-stuck");
    clearSessionDeleted("settle-fenced-stuck");
  });
});

describe("runAgentStream — what the run resolves with", () => {
  const priced = (extra: Record<string, unknown> = {}) =>
    ({
      type: "message_end",
      message: {
        model: "m1",
        provider: "p",
        usage: { input: 3, output: 2, cost: { total: 0.5 } },
        ...extra,
      },
    }) as unknown as AgentEvent;

  it("resolves with no error and the turn's usage when the run completes", async () => {
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(priced());
      handler.onDone();
    });
    const result = await runAgentStream(
      fakeStream(),
      options("rs-result-ok", new PendingDecisions()),
    );
    expect(result.error).toBeNull();
    expect(result.usage).toMatchObject({ model: "m1", inputTokens: 3, outputTokens: 2, cost: 0.5 });
  });

  it("resolves with a model call that ended in an error", async () => {
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(priced({ stopReason: "error", errorMessage: "overloaded" }));
      handler.onDone();
    });
    const result = await runAgentStream(
      fakeStream(),
      options("rs-result-model", new PendingDecisions()),
    );
    expect(result.error).toBe("overloaded");
    expect(result.usage?.cost).toBe(0.5);
  });

  it("explains a reply the provider ended without a reason, live and on reload", async () => {
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(priced({ stopReason: "error", errorMessage: "An unknown error occurred" }));
      handler.onDone();
    });
    const stream = fakeStream();
    const run = options("rs-result-no-reason", new PendingDecisions());
    const result = await runAgentStream(stream, run);
    const frame = JSON.parse(stream.events.find((e) => e.event === "message_end")!.data);
    expect(frame.message.errorMessage).toBe(NO_REASON_ERROR);
    expect(result.error).toBe(NO_REASON_ERROR);
    expect(run.sessionManager.appendMessage).toHaveBeenCalledWith(
      "assistant",
      "",
      ATTRIBUTION,
      expect.objectContaining({ runError: NO_REASON_ERROR }),
      expect.anything(),
    );
  });

  it("estimates the output of a reply cut short, live and on reload", async () => {
    const message = {
      model: "m1",
      provider: "p",
      stopReason: "aborted",
      content: [
        { type: "thinking", thinking: "t".repeat(100) },
        { type: "text", text: "x".repeat(300) },
      ],
      usage: {
        input: 4,
        output: 2,
        cacheRead: 1000,
        cacheWrite: 0,
        totalTokens: 1006,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      },
    };
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({ type: "message_end", message } as unknown as AgentEvent);
      handler.onDone();
    });
    const stream = fakeStream();
    const cost = { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 };
    const run = {
      ...options("rs-result-cut", new PendingDecisions()),
      agent: { state: { model: { cost } } } as never,
    };
    const result = await runAgentStream(stream, run);
    const frame = JSON.parse(stream.events.find((e) => e.event === "message_end")!.data);
    expect(frame.message.usage).toMatchObject({ input: 4, output: 100, totalTokens: 1104 });
    expect(result.usage).toMatchObject({ inputTokens: 4, outputTokens: 100, totalTokens: 1104 });
    expect(result.usage?.cost).toBeCloseTo(0.001004, 9);
    expect(run.sessionManager.appendMessage).toHaveBeenCalledWith(
      "assistant",
      "",
      ATTRIBUTION,
      expect.anything(),
      expect.objectContaining({ outputTokens: 100, totalTokens: 1104 }),
    );
    // The agent keeps this message in its context, so it must not change.
    expect(message.usage.output).toBe(2);
  });

  it("resolves with the run's own error, sanitised as the SSE frame carries it", async () => {
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onError(new Error("provider unavailable"));
    });
    const stream = fakeStream();
    const result = await runAgentStream(stream, options("rs-result-err", new PendingDecisions()));
    const frame = stream.events.find((e) => e.event === "error");
    expect(result.error).toBe((JSON.parse(frame!.data) as { message: string }).message);
    expect(result.usage).toBeUndefined();
  });
});

describe("runAgentStream — the turn's usage frame", () => {
  // A model with a long-context tier streams a cost of 0 on every call; the
  // turn is priced from the price file when it is persisted.
  const zeroCostCall = (input: number, output: number, totalTokens: number) =>
    ({
      type: "message_end",
      message: {
        model: "claude-haiku-5-5",
        provider: "anthropic",
        usage: { input, output, totalTokens, cost: { total: 0 } },
      },
    }) as unknown as AgentEvent;

  it("sends the priced cost the stream reported as 0, as persisted, before done", async () => {
    pricing.catalogueCost = 0.0123;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(zeroCostCall(1_200, 80, 1_280));
      handler.onDone();
    });
    const stream = fakeStream();
    const opts = options("rs-usage-priced", new PendingDecisions());
    const result = await runAgentStream(stream, opts);

    const names = stream.events.map((e) => e.event);
    expect(names.slice(-2)).toEqual(["usage", "done"]);
    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame).toEqual({
      inputTokens: 1_200,
      outputTokens: 80,
      cost: 0.0123,
      totalTokens: 1_280,
    });
    // The same numbers the final row stores and a reload shows.
    const rows = opts.sessionManager.appendMessage.mock.calls as unknown as unknown[][];
    const persisted = rows.at(-1)?.at(-1);
    expect(persisted).toMatchObject({ inputTokens: 1_200, outputTokens: 80, cost: 0.0123 });
    expect(result.usage?.cost).toBe(0.0123);
  });

  it("carries the whole turn, not the last call", async () => {
    pricing.catalogueCost = 0.01;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(zeroCostCall(1_000, 50, 1_050));
      handler.onEvent(zeroCostCall(1_100, 70, 2_220));
      handler.onDone();
    });
    const stream = fakeStream();
    await runAgentStream(stream, options("rs-usage-turn", new PendingDecisions()));

    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame).toEqual({
      inputTokens: 2_100,
      outputTokens: 120,
      cost: 0.02,
      totalTokens: 2_220,
    });
  });

  it("sends the cost at the precision the row stores it", async () => {
    // cost_usd is Decimal(10, 6). Unrounded, 0.00024996 shows as $0.0002 live
    // while the stored 0.000250 shows as $0.0003 after a reload.
    pricing.catalogueCost = 0.00024996;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(zeroCostCall(4, 46, 29_712));
      handler.onDone();
    });
    const stream = fakeStream();
    const opts = options("rs-usage-rounded", new PendingDecisions());
    await runAgentStream(stream, opts);

    const rows = opts.sessionManager.appendMessage.mock.calls as unknown as unknown[][];
    expect(rows.at(-1)?.at(-1)).toMatchObject({ cost: 0.00025 });
    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame.cost).toBe(0.00025);
  });

  it("still sends the turn's usage when the run fails after a call", async () => {
    pricing.catalogueCost = 0.004;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent(zeroCostCall(900, 10, 910));
      handler.onError(new Error("provider unavailable"));
    });
    const stream = fakeStream();
    await runAgentStream(stream, options("rs-usage-error", new PendingDecisions()));

    const names = stream.events.map((e) => e.event);
    expect(names).toContain("error");
    expect(names).not.toContain("done");
    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame).toMatchObject({ inputTokens: 900, outputTokens: 10, cost: 0.004 });
  });

  it("sends the stored usage when it is 0 in, 0 out and $0", async () => {
    // A reply read wholly from the prompt cache, on a model with no price: the row
    // stores 0 / 0 / $0 and a reload shows that usage line, so the live one must too.
    pricing.catalogueCost = 0;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "cached answer" },
      } as unknown as AgentEvent);
      handler.onEvent({
        type: "message_end",
        message: {
          model: "unpriced-model",
          provider: "p",
          usage: { input: 0, output: 0, cacheRead: 400, totalTokens: 400, cost: { total: 0 } },
        },
      } as unknown as AgentEvent);
      handler.onDone();
    });
    const stream = fakeStream();
    const opts = options("rs-usage-zero", new PendingDecisions());
    await runAgentStream(stream, opts);

    const rows = opts.sessionManager.appendMessage.mock.calls as unknown as unknown[][];
    expect(rows.at(-1)?.at(-1)).toMatchObject({ inputTokens: 0, outputTokens: 0, cost: 0 });
    expect(stream.events.map((e) => e.event).slice(-2)).toEqual(["usage", "done"]);
    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame).toEqual({ inputTokens: 0, outputTokens: 0, cost: 0, totalTokens: 400 });
  });

  it("sends no usage when the row stores none: a call that failed before producing anything", async () => {
    pricing.catalogueCost = 0;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({
        type: "message_end",
        message: {
          model: "m1",
          provider: "p",
          stopReason: "error",
          errorMessage: "invalid api key",
          usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
        },
      } as unknown as AgentEvent);
      handler.onDone();
    });
    const stream = fakeStream();
    const opts = options("rs-usage-none", new PendingDecisions());
    await runAgentStream(stream, opts);

    const rows = opts.sessionManager.appendMessage.mock.calls as unknown as unknown[][];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.at(-1)?.at(-1)).toBeUndefined();
    expect(stream.events.map((e) => e.event)).not.toContain("usage");
  });

  // A tool-only turn: its rows are the tool step, then the usage-carrying final row.
  const toolOnlyTurn = async (failingRole: string) => {
    pricing.catalogueCost = 0.003;
    mockedRunAgent.mockImplementation(async (_agent, _msg, handler: AgentEventHandler) => {
      handler.onEvent({
        type: "tool_execution_start",
        toolCallId: "tc1",
        toolName: "search",
        args: {},
      } as unknown as AgentEvent);
      handler.onEvent({
        type: "tool_execution_end",
        toolCallId: "tc1",
        toolName: "search",
        result: "ok",
        isError: false,
      } as unknown as AgentEvent);
      handler.onEvent(zeroCostCall(300, 12, 312));
      handler.onDone();
    });
    const landed: string[] = [];
    const opts = {
      ...options(`rs-usage-lost-${failingRole}`, new PendingDecisions()),
      sessionManager: {
        appendMessage: vi.fn(async (role: string) => {
          if (role === failingRole) throw new Error("db down");
          landed.push(role);
          return {} as never;
        }),
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stream = fakeStream();
    const result = await runAgentStream(stream, opts);
    return { landed, result, names: stream.events.map((e) => e.event), stream };
  };

  it("sends no usage when the final row fails to save, while the tool row before it lands", async () => {
    // A reload of this turn shows no usage line, so the live one must not either.
    const { landed, names, result } = await toolOnlyTurn("assistant");

    expect(landed).toEqual(["tool_step"]);
    expect(names).not.toContain("usage");
    expect(names.at(-1)).toBe("done");
    // The Loop route reads the run's result, not the row: that is unchanged.
    expect(result.usage?.cost).toBe(0.003);
  });

  it("still sends the usage when an earlier row failed and the final row landed", async () => {
    const { landed, stream } = await toolOnlyTurn("tool_step");

    expect(landed).toEqual(["assistant"]);
    const frame = JSON.parse(stream.events.find((e) => e.event === "usage")!.data);
    expect(frame).toEqual({ inputTokens: 300, outputTokens: 12, cost: 0.003, totalTokens: 312 });
  });
});
