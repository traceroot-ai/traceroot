import { describe, expect, it, vi } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { publicErrorMessage } from "@traceroot/core/public-error";
import { PendingDecisions } from "../pending-decisions.js";
import { runAgentStream, type AgentRunStream } from "../run-stream.js";

// What the root span is marked with, without exporting a trace.
const root = vi.hoisted(() => ({ error: undefined as Error | undefined }));
vi.mock("../self-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../self-trace.js")>()),
  withAgentTrace: async (
    _meta: unknown,
    run: () => Promise<unknown>,
    options: { runError?: (value: unknown) => Error | undefined },
  ) => {
    const value = await run();
    root.error = options.runError?.(value);
    return { value, trace: "pending" };
  },
}));

const model = {
  id: "claude-sonnet-4-5",
  api: "anthropic-messages",
  provider: "anthropic",
} as never;

/**
 * Runs a real pi-agent-core Agent through runAgentStream and returns what the
 * chat receives and what a reload reads back.
 */
async function run(agent: Agent, sessionId: string) {
  root.error = undefined;
  const frames: Array<{ event?: string; data: string }> = [];
  const stream: AgentRunStream = {
    writeSSE: async (message) => {
      frames.push(message);
    },
    write: async () => undefined,
    onAbort: () => undefined,
  };
  const appendMessage = vi.fn(async (..._args: unknown[]) => ({ id: `${sessionId}-row` }) as never);
  const result = await runAgentStream(stream, {
    agent,
    message: "why did checkout fail?",
    sessionId,
    channelUserId: "u1",
    isByok: false,
    sessionManager: { appendMessage },
    attribution: { turnKind: "chat" },
    decisions: new PendingDecisions(),
    trace: {
      traceId: "a".repeat(32),
      projectId: "p1",
      kind: "chat",
      name: "pi-mono",
      metadata: {},
    },
  });
  const agentEnds = frames
    .filter((f) => f.event === "agent_end")
    .map((f) => JSON.parse(f.data) as { messages: Array<{ stopReason?: string }> });
  return {
    result,
    events: frames.map((f) => f.event),
    errorFrames: frames
      .filter((f) => f.event === "error")
      .map((f) => (JSON.parse(f.data) as { message: string }).message),
    runErrors: appendMessage.mock.calls
      .map((call) => (call[3] as { runError?: string } | undefined)?.runError)
      .filter((runError) => runError !== undefined),
    lastStopReason: agentEnds.at(-1)?.messages.at(-1)?.stopReason,
    // The error text the chat reads off the model call's message_end.
    modelErrorTexts: frames
      .filter((f) => f.event === "message_end")
      .map((f) => (JSON.parse(f.data) as { message: { errorMessage?: string } }).message)
      .map((message) => message.errorMessage)
      .filter((text) => text !== undefined),
  };
}

describe("runAgentStream with the agent SDK's run loop", () => {
  it("reports a model stream that cannot be opened as the run's error, once", async () => {
    const raw =
      "No API key for provider: anthropic\n    at streamSimpleAnthropic (anthropic.js:558:15)";
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        throw new Error(raw);
      },
    });

    const r = await run(agent, "loop-fail-stream");

    // pi resolved prompt() and ended the run with the failure on agent_end.
    expect(r.lastStopReason).toBe("error");
    expect(r.errorFrames).toEqual([publicErrorMessage(new Error(raw))]);
    expect(r.errorFrames[0]).toBe("No API key for provider: anthropic");
    expect(r.events).not.toContain("done");
    // A reload shows what was stored, so it must be exactly what the chat got.
    expect(r.runErrors).toEqual(r.errorFrames);
    expect(r.result.error).toBe(r.errorFrames[0]);
    expect(root.error?.message).toBe(r.errorFrames[0]);
  });

  it("reports a key lookup that rejects as the run's error, once", async () => {
    const agent = new Agent({
      initialState: { model },
      getApiKey: async () => {
        throw new Error("key lookup failed: connection refused");
      },
      streamFn: () => {
        throw new Error("never reached");
      },
    });

    const r = await run(agent, "loop-fail-key");

    expect(r.lastStopReason).toBe("error");
    expect(r.errorFrames).toEqual(["key lookup failed: connection refused"]);
    expect(r.events).not.toContain("done");
    expect(r.runErrors).toEqual(["key lookup failed: connection refused"]);
    expect(r.result.error).toBe("key lookup failed: connection refused");
    expect(root.error?.message).toBe("key lookup failed: connection refused");
  });

  it("leaves an aborted run without an error", async () => {
    // A deleted session or a Loop run's deadline aborts the agent while its
    // key lookup is in flight; pi ends that run with stopReason "aborted".
    const agent: Agent = new Agent({
      initialState: { model },
      getApiKey: async () => {
        agent.abort();
        throw new Error("lookup interrupted");
      },
      streamFn: () => {
        throw new Error("never reached");
      },
    });

    const r = await run(agent, "loop-abort");

    expect(r.lastStopReason).toBe("aborted");
    expect(r.errorFrames).toEqual([]);
    expect(r.events.at(-1)).toBe("done");
    expect(r.runErrors).toEqual([]);
    expect(r.result.error).toBeNull();
    expect(root.error).toBeUndefined();
  });

  it("reports a model call's error once, not again for the agent_end after it", async () => {
    const failed: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "401 invalid x-api-key",
      content: [],
      timestamp: 1,
    };
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "error", reason: "error", error: failed });
        return s;
      },
    });

    const r = await run(agent, "loop-model-error");

    // The agent_end that closes the run carries the same failed message.
    expect(r.lastStopReason).toBe("error");
    // The chat shows it from message_end; no run-level frame repeats it.
    expect(r.errorFrames).toEqual([]);
    expect(r.events.at(-1)).toBe("done");
    expect(r.runErrors).toEqual(["401 invalid x-api-key"]);
    expect(r.result.error).toBe("401 invalid x-api-key");
  });

  it("shows and stores the same public text for a model call's multi-line error", async () => {
    const raw = "401 invalid x-api-key\n    at fetchAnthropic (anthropic.js:558:15)";
    const failed: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: raw,
      content: [],
      timestamp: 1,
    };
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "error", reason: "error", error: failed });
        return s;
      },
    });

    const r = await run(agent, "loop-model-error-multiline");

    // The chat reads the model error off message_end; the reload reads runError.
    expect(r.modelErrorTexts).toEqual(["401 invalid x-api-key"]);
    expect(r.runErrors).toEqual(r.modelErrorTexts);
    expect(r.result.error).toBe("401 invalid x-api-key");
  });
});
