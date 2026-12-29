import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  Type,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { PendingDecisions } from "../pending-decisions.js";
import { claimRun, releaseRun, runAgentStream, stopRun } from "../run-stream.js";

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {},
  priceReportedCall: async (_model: string, call: { cost: number }) => call.cost,
}));

const usage = (input: number, output: number, total: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

/** The SDK's own loop over a scripted model: each call plays the next reply. */
function scriptedAgent(replies: AssistantMessage["content"][], tools: AgentTool[]) {
  const calls = { live: 0, lastRoles: [] as string[] };
  const agent = new Agent({ initialState: { systemPrompt: "", tools } });
  agent.streamFn = (_model, context, options) => {
    calls.lastRoles = context.messages.map((m) => m.role);
    const stream = createAssistantMessageEventStream();
    const aborted = options?.signal?.aborted ?? false;
    const content = aborted ? [] : (replies[calls.live++] ?? []);
    const message: AssistantMessage = {
      role: "assistant",
      content,
      api: "test",
      provider: "test",
      model: "test-model",
      usage: aborted ? usage(0, 0, 0) : usage(10, 5, 0.01),
      stopReason: aborted
        ? "aborted"
        : content.some((c) => c.type === "toolCall")
          ? "toolUse"
          : "stop",
      timestamp: 0,
    };
    queueMicrotask(() => {
      if (message.stopReason === "aborted") {
        stream.push({ type: "error", reason: "aborted", error: message });
        return;
      }
      stream.push({ type: "start", partial: message });
      for (const [contentIndex, part] of content.entries()) {
        if (part.type !== "text") continue;
        stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: message });
      }
      stream.push({
        type: "done",
        reason: message.stopReason as "stop" | "toolUse",
        message,
      });
    });
    return stream;
  };
  return { agent, calls };
}

describe("stopping a turn that is running a tool", () => {
  it("ends the tool, calls the model no more, and leaves the session usable", async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let sideEffect = false;
    const slow: AgentTool = {
      name: "slow",
      label: "slow",
      description: "",
      parameters: Type.Object({}),
      execute: (_id, _params, signal) =>
        new Promise((resolve, reject) => {
          toolStarted();
          const timer = setTimeout(() => {
            sideEffect = true;
            resolve({ content: [], details: undefined });
          }, 50);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        }),
    };
    const { agent, calls } = scriptedAgent(
      [
        [
          { type: "text", text: "Looking." },
          { type: "toolCall", id: "tc1", name: "slow", arguments: {} },
        ],
        [{ type: "text", text: "Second answer." }],
      ],
      [slow],
    );
    const appendMessage = vi.fn(async (..._row: unknown[]) => ({}) as never);
    const events: string[] = [];
    const run = (message: string) =>
      runAgentStream(
        {
          writeSSE: ({ event }) => void events.push(event ?? ""),
          write: () => {},
          onAbort: () => {},
        },
        {
          agent,
          message,
          sessionId: "loop",
          channelUserId: "u1",
          isByok: false,
          sessionManager: { appendMessage },
          attribution: { turnKind: "chat" },
          decisions: new PendingDecisions(),
        },
      );

    const owner = { userId: "u1", turnId: "t1" };
    claimRun("loop", owner);
    const running = run("go");
    await started;
    expect(stopRun("loop", owner)).toBe(true);
    await running;
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(sideEffect).toBe(false);
    expect(calls.live).toBe(1);
    expect(events).toContain("stopped");
    // The call made before the stop is still counted, on the stopped segment.
    const last = appendMessage.mock.calls.at(-1)!;
    expect(last[0]).toBe("assistant");
    expect(last[3]).toMatchObject({ stopped: true });
    expect(last[4]).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cost: 0.01,
      totalTokens: 15,
    });

    // The next message gets a normal answer from the same session.
    expect(claimRun("loop", { userId: "u1", turnId: "t2" })).toBe(true);
    await run("again");
    const answer = appendMessage.mock.calls.at(-1)!;
    expect(answer[1]).toBe("Second answer.");
    expect(answer[3] ?? {}).not.toHaveProperty("stopped");
    // The stopped turn is closed off, so two user messages never meet.
    expect(calls.lastRoles.slice(-2)).toEqual(["assistant", "user"]);
    releaseRun("loop");
  });
});
