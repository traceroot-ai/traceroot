import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { getOrCreateAgent, runAgent, type AgentRunnerConfig } from "../agent.js";
import { pendingDecisions } from "../pending-decisions.js";
import { InvalidProviderUrlError } from "@traceroot/core/provider-url";
import { bedrockCallOptions, fetchProviderConfig } from "@traceroot/core/model-resolver";

// Keep the module graph off Prisma and the DB: the agent cache logic under
// test only needs a context-loading stub and a resolvable model.
const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns", () => ({ lookup: dnsLookup }));
vi.mock("@traceroot/core", () => ({
  ADAPTER_TO_PI_AI: {},
  BEDROCK_USE_DEFAULT_CREDENTIALS: "__bedrock_default__",
  ModelSource: { SYSTEM: "system", BYOK: "byok" },
}));
vi.mock("@traceroot/core/model-resolver", () => ({
  resolvePiModel: vi.fn(() => ({ id: "test-model", provider: "anthropic" })),
  fetchProviderConfig: vi.fn(async () => null),
  findByokKeyForPiProvider: vi.fn(async () => null),
  invalidateProviderConfigCache: vi.fn(),
  bedrockCallOptions: vi.fn(() => undefined),
}));
// The agent's own pi-ai (not the agent SDK's pinned copy): a Bedrock BYOK run
// streams through it. Everything else in it stays real.
const compatStreamSimple = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-ai/compat")>()),
  streamSimple: compatStreamSimple,
}));
vi.mock("../session.js", () => ({
  // A class, not an arrow-function mock: the agent constructs it with `new`.
  SessionManager: class {
    buildContext = vi.fn(async () => []);
  },
}));

function fakeTool(name: string): AgentTool<any> {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => ({ content: [], details: undefined }),
  } as unknown as AgentTool<any>;
}

function config(
  sessionId: string,
  tools: AgentTool<any>[],
  systemPrompt = "sp",
): AgentRunnerConfig {
  return {
    sessionId,
    projectId: "p1",
    workspaceId: "w1",
    userId: "u1",
    systemPrompt,
    tools,
  };
}

describe("getOrCreateAgent", () => {
  it("guards the existing agent SDK stream transport before private DNS can connect", async () => {
    const nativeFetch = globalThis.fetch;
    const transportErrors: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      try {
        return await nativeFetch(...args);
      } catch (error) {
        transportErrors.push(error);
        throw error;
      }
    });
    try {
      dnsLookup.mockImplementation((_host, _options, callback) =>
        callback(null, [{ address: "127.0.0.1", family: 4 }]),
      );
      const { agent } = await getOrCreateAgent(config("provider-network-session", []));
      const stream = await agent.streamFn(
        {
          id: "custom-model",
          name: "custom-model",
          provider: "openai",
          api: "openai-completions",
          baseUrl: "https://agent-provider.example/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 1024,
        },
        { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { apiKey: "test-key", maxRetries: 0 },
      );
      expect((await stream.result()).stopReason).toBe("error");
      // Only a Bedrock BYOK run leaves the agent SDK's own stream function.
      expect(compatStreamSimple).not.toHaveBeenCalled();
      // pi-ai reduces SDK failures to an error message, so inspect the unchanged
      // native fetch rejection to prove this was the policy, not another SDK error.
      expect(transportErrors).toEqual([
        expect.objectContaining({ cause: expect.any(InvalidProviderUrlError) }),
      ]);
      expect(dnsLookup).toHaveBeenCalledWith(
        "agent-provider.example",
        { all: true },
        expect.any(Function),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("registers a session-bound write policy hook on the agent", async () => {
    const { agent } = await getOrCreateAgent(config("hook-session", [fakeTool("a")]));

    // The hook is bound to THIS session: with an attended channel registered
    // for it, a confirm-class registry write (create_detector) parks instead
    // of resolving — proving both the registry policies and the session id
    // reached the hook.
    const emitted: Array<{ decisionId: string }> = [];
    pendingDecisions.registerChannel("hook-session", {
      userId: "u1",
      emit: (event) => emitted.push(event),
      keepalive: vi.fn(),
    });
    try {
      const context = {
        toolCall: { type: "toolCall", id: "tc-1", name: "create_detector", arguments: {} },
        args: {},
      } as unknown as BeforeToolCallContext;
      let settled = false;
      const result = agent.beforeToolCall!(context).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(pendingDecisions.pendingCount("hook-session")).toBe(1);

      pendingDecisions.decide(emitted[0].decisionId, "hook-session", { action: "create" });
      await expect(result).resolves.toBeUndefined();
    } finally {
      pendingDecisions.releaseSession("hook-session", "test cleanup");
      const channel = pendingDecisions.channelFor("hook-session");
      if (channel) pendingDecisions.unregisterChannel("hook-session", channel);
    }
  });

  it("refreshes tool closures on cached agents so per-request context never goes stale", async () => {
    const first = await getOrCreateAgent(config("cache-session", [fakeTool("stale")]));
    const second = await getOrCreateAgent(config("cache-session", [fakeTool("fresh")]));

    // Same cached agent (same session, same model)...
    expect(second.agent).toBe(first.agent);
    // ...but the tools must be this request's closures, not the first's:
    // write tools close over projectId, and the session cache outlives a
    // project switch, so stale closures would write into the wrong project.
    expect(second.agent.state.tools.map((t) => t.name)).toEqual(["fresh"]);
  });

  it("refreshes the system prompt on cached agents so the model never reasons about stale context", async () => {
    // The prompt carries per-request context (current trace/session/project);
    // pi-agent-core reads state.systemPrompt at prompt time, so a cache hit
    // that keeps the constructed-time prompt would have the model reason
    // about one context while its refreshed tools bind to another.
    const first = await getOrCreateAgent(
      config("prompt-session", [fakeTool("a")], "Currently viewing Trace ID: T1"),
    );
    const second = await getOrCreateAgent(
      config("prompt-session", [fakeTool("a")], "Currently viewing Trace ID: T2"),
    );

    expect(second.agent).toBe(first.agent);
    expect(second.agent.state.systemPrompt).toBe("Currently viewing Trace ID: T2");
  });

  it("streams a Bedrock BYOK run with the provider's own AWS keys and region", async () => {
    const row = {
      adapter: "amazon-bedrock",
      key: '{"awsAccessKeyId":"AKIDSTOREDKEYEXAMPLE","awsSecretAccessKey":"s"}',
      baseUrl: null,
      config: { awsRegion: "eu-west-3" },
    };
    const callOptions = {
      apiKey: undefined,
      env: {
        AWS_REGION: "eu-west-3",
        AWS_ACCESS_KEY_ID: "AKIDSTOREDKEYEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "s",
      },
    };
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce(row);
    vi.mocked(bedrockCallOptions).mockReturnValueOnce(callOptions);
    const stream = { result: async () => ({ stopReason: "stop" }) };
    compatStreamSimple.mockReturnValueOnce(stream);

    const { agent } = await getOrCreateAgent({
      ...config("bedrock-session", []),
      model: "openai.gpt-5.4",
      providerName: "my-bedrock",
      source: "byok",
    });
    expect(bedrockCallOptions).toHaveBeenCalledWith(row);

    const model = {
      id: "openai.gpt-5.4",
      provider: "amazon-bedrock",
      api: "bedrock-converse-stream",
    };
    const context = { messages: [] };
    const returned = await agent.streamFn(model as never, context, {
      apiKey: row.key,
      maxRetries: 0,
    });
    expect(returned).toBe(stream);
    // The stored key JSON is not handed over as an API key; the keys and
    // region travel as the call's AWS settings instead.
    expect(compatStreamSimple).toHaveBeenCalledWith(model, context, {
      maxRetries: 0,
      ...callOptions,
    });
  });
});

describe("runAgent input attribution", () => {
  it.each(["chat", "rca_followup", "rca_execution"] as const)(
    "retains the trusted %s source when prompting",
    async (turnKind) => {
      const prompt = vi.fn(async () => {});
      const unsubscribe = vi.fn();
      const agent = { prompt, subscribe: () => unsubscribe } as unknown as Agent;
      const onDone = vi.fn();
      await runAgent(agent, "request", { onEvent: vi.fn(), onError: vi.fn(), onDone }, turnKind);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledWith(
        turnKind === "rca_execution"
          ? { role: "automatedRca", content: "request", timestamp: expect.any(Number) }
          : "request",
      );
      expect(onDone).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
    },
  );
});
