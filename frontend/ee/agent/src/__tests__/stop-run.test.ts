import { AUTH } from "./internal-auth-support.js";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  Type,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEventHandler } from "../agent.js";
import { getSession } from "../session.js";
import { claimRun, releaseRun, runAgentStream, stopRun } from "../run-stream.js";
import { stopRoute } from "../stop-route.js";
import { createWritePolicyHook } from "../tools/write-policy.js";

const live = vi.hoisted(() => ({ agent: undefined as { abort(): void } | undefined }));

vi.mock("../agent.js", () => ({
  abortSessionRun: () => live.agent?.abort(),
  runAgent: async (agent: Agent, message: string, handler: AgentEventHandler) => {
    const unsubscribe = agent.subscribe((event) => handler.onEvent(event));
    await agent.prompt(message);
    handler.onDone();
    unsubscribe();
  },
}));
vi.mock("../session.js", () => ({ getSession: vi.fn(), stampTraceStatus: vi.fn() }));
vi.spyOn(console, "log").mockImplementation(() => {});

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A real agent loop: one reply asking for two tools, then a closing answer. */
function setup() {
  let modelCalls = 0;
  let started!: () => void;
  const firstToolRunning = new Promise<void>((resolve) => (started = resolve));
  const ran: string[] = [];
  const tool = (name: string, execute: AgentTool["execute"]): AgentTool => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute,
  });
  const done = { content: [{ type: "text" as const, text: "done" }], details: undefined };
  const agent = new Agent({
    toolExecution: "sequential",
    beforeToolCall: createWritePolicyHook([]),
    streamFn: (model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const aborted = options?.signal?.aborted ?? false;
      if (!aborted) modelCalls += 1;
      const first = modelCalls === 1 && !aborted;
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: USAGE,
        timestamp: 0,
        stopReason: aborted ? "aborted" : first ? "toolUse" : "stop",
        content: first
          ? ["slow", "next"].map((name) => ({ type: "toolCall", id: name, name, arguments: {} }))
          : [{ type: "text", text: "late answer" }],
      };
      queueMicrotask(() =>
        message.stopReason === "aborted"
          ? stream.push({ type: "error", reason: "aborted", error: message })
          : stream.push({ type: "done", reason: first ? "toolUse" : "stop", message }),
      );
      return stream;
    },
  });
  agent.state.tools = [
    tool("slow", async (_id, _args, signal) => {
      started();
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve());
        setTimeout(resolve, 200);
      });
      ran.push(signal?.aborted ? "slow aborted" : "slow finished");
      return done;
    }),
    tool("next", async () => {
      ran.push("next");
      return done;
    }),
  ];
  live.agent = agent;
  const run = () =>
    runAgentStream(
      { writeSSE: async () => {}, write: async () => {}, onAbort: () => {} },
      {
        agent,
        message: "go",
        sessionId: "s1",
        channelUserId: "u1",
        isByok: false,
        sessionManager: { appendMessage: async () => ({}) as never },
        attribution: { turnKind: "chat" },
      },
    );
  return { run, ran, firstToolRunning, modelCalls: () => modelCalls };
}

const post = (userId = "u1") =>
  stopRoute.request("/api/v1/projects/p1/sessions/s1/stop", {
    method: "POST",
    headers: { ...AUTH, "x-user-id": userId },
  });

beforeEach(() => {
  releaseRun("s1");
  vi.mocked(getSession).mockResolvedValue({ id: "s1" } as never);
});

describe("stopping a run", () => {
  it("aborts the running tool and starts no other tool or model call", async () => {
    const turn = setup();
    claimRun("s1", "u1");
    const finished = turn.run();
    await turn.firstToolRunning;

    const response = await post();

    expect(await response.json()).toEqual({ stopped: true, settled: true });
    await finished;
    expect(turn.ran).toEqual(["slow aborted"]);
    expect(turn.modelCalls()).toBe(1);
    expect(claimRun("s1", "u1")).toBe(true);
  });

  it("stops a run that hasn't reached the model yet, and only that run", async () => {
    const turn = setup();
    claimRun("s1", "u1");
    expect(stopRun("s1", "u1")).toBe(true);
    await turn.run();
    expect(turn.modelCalls()).toBe(0);

    claimRun("s1", "u1");
    await turn.run();
    expect(turn.modelCalls()).toBe(2);
  });

  it("reports nothing to stop when no run is in flight", async () => {
    expect(await (await post()).json()).toEqual({ stopped: false, settled: true });
  });

  it.each([
    ["another user's run", "u1"],
    ["a run no user started", undefined],
  ])("leaves %s alone", async (_name, owner) => {
    const turn = setup();
    claimRun("s1", owner);
    const finished = turn.run();
    await turn.firstToolRunning;
    expect(await (await post("u2")).json()).toEqual({ stopped: false, settled: true });
    await finished;
    expect(turn.ran).toEqual(["slow finished", "next"]);
  });

  it("refuses a session the caller can't see", async () => {
    vi.mocked(getSession).mockResolvedValue(null as never);
    claimRun("s1", "u1");
    expect((await post()).status).toBe(404);
    expect(claimRun("s1", "u1")).toBe(false);
  });
});
