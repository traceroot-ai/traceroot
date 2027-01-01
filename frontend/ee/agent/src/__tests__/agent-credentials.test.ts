import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
import { BEDROCK_USE_DEFAULT_CREDENTIALS, ModelSource } from "@traceroot/core/llm-providers";
import {
  fetchProviderConfig,
  findByokKeyForPiProvider,
  type ProviderModelConfig,
} from "@traceroot/core/model-resolver";
import {
  abortSessionRun,
  getOrCreateAgent,
  invalidateProviderCache,
  removeAgent,
  type AgentRunnerConfig,
} from "../agent.js";
import { getSystemPrompt } from "../prompts/system.js";

// Keep the real model resolver and Agent, with local credential stores and history.
vi.mock("@earendil-works/pi-ai/compat", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-ai/compat")>()),
  getEnvApiKey: vi.fn(() => "hosted-key"),
}));
vi.mock("@traceroot/core/model-resolver", async (original) => ({
  ...(await original<typeof import("@traceroot/core/model-resolver")>()),
  fetchProviderConfig: vi.fn(),
  findByokKeyForPiProvider: vi.fn(async () => null),
}));
vi.mock("../session.js", () => ({
  SessionManager: class {
    async buildContext() {
      return [];
    }
  },
}));

const byok: ProviderModelConfig = {
  adapter: "openai",
  key: "workspace-key",
  baseUrl: "https://provider.example/v1",
  config: null,
};

function request(sessionId: string): AgentRunnerConfig {
  return {
    sessionId,
    workspaceId: "ws",
    projectId: "project",
    userId: "user",
    systemPrompt: getSystemPrompt({ projectId: "project" }),
    tools: [],
    source: ModelSource.BYOK,
    providerName: "custom",
    model: "custom-model",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchProviderConfig).mockResolvedValue(byok);
});

describe("agent credentials", () => {
  it("rejects an unknown source without selecting a hosted credential", async () => {
    await expect(
      getOrCreateAgent({ ...request("invalid-source"), source: "invalid" as ModelSource }),
    ).rejects.toThrow(/source/);
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it("requires a named, enabled BYOK provider", async () => {
    await expect(
      getOrCreateAgent({ ...request("unnamed"), providerName: undefined }),
    ).rejects.toThrow(/BYOK provider/);
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce(null);
    await expect(getOrCreateAgent(request("disabled"))).rejects.toThrow(/BYOK provider/);
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it.each([" ", BEDROCK_USE_DEFAULT_CREDENTIALS])(
    "rejects an invalid cached BYOK credential (%j) before the SDK can use a default",
    async (key) => {
      vi.mocked(fetchProviderConfig).mockResolvedValueOnce({ ...byok, key });
      await expect(getOrCreateAgent(request("invalid-" + key))).rejects.toThrow(/BYOK/);
      expect(findByokKeyForPiProvider).not.toHaveBeenCalled();
      expect(getEnvApiKey).not.toHaveBeenCalled();
    },
  );

  it("keeps the selected key with its endpoint across model calls and invalidation", async () => {
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce({ ...byok, adapter: "deepseek" });
    const config = request("in-flight");
    const { agent } = await getOrCreateAgent(config);
    const calls: { baseUrl: string; key?: string }[] = [];
    agent.streamFn = (model, _context, options) => {
      calls.push({ baseUrl: model.baseUrl, key: options?.apiKey });
      if (calls.length === 1) {
        invalidateProviderCache("ws", "custom");
        vi.mocked(fetchProviderConfig).mockResolvedValue(null);
        agent.followUp({ role: "user", content: "Summarize the findings", timestamp: 2 });
      }
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: "done",
        reason: "stop",
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "text", text: "Done" }],
          timestamp: 1,
          stopReason: "stop",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      });
      // The agent pins another pi-ai version. Check the shared public stream
      // interface without requiring the two classes to share private fields.
      type AgentStream = Awaited<ReturnType<typeof agent.streamFn>>;
      const events: Pick<AgentStream, keyof AgentStream> = stream;
      return events as AgentStream;
    };

    await agent.prompt("Explain the error in this trace");
    expect(calls).toEqual([
      { baseUrl: byok.baseUrl, key: byok.key },
      { baseUrl: byok.baseUrl, key: byok.key },
    ]);
    expect(fetchProviderConfig).toHaveBeenCalledTimes(1);
    await expect(getOrCreateAgent(config)).rejects.toThrow(/BYOK provider/);
    expect(findByokKeyForPiProvider).not.toHaveBeenCalled();
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it("only reuses a cached credential for the exact workspace, provider and model", async () => {
    const config = { ...request("cached"), model: "chat:v1", providerName: "gateway" };
    const { agent } = await getOrCreateAgent(config);
    invalidateProviderCache("other-workspace", "gateway");
    expect((await getOrCreateAgent(config)).agent).toBe(agent);

    const changed = { ...config, model: "chat", providerName: "v1:gateway" };
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce({ ...byok, key: "second-key" });
    const second = await getOrCreateAgent(changed);
    expect(await second.agent.getApiKey!("openai")).toBe("second-key");
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce(null);
    await expect(getOrCreateAgent({ ...changed, workspaceId: "other-workspace" })).rejects.toThrow(
      /BYOK provider/,
    );
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it("only aborts the agent while its session is cached", async () => {
    const { agent } = await getOrCreateAgent(request("abort"));
    const abort = vi.spyOn(agent, "abort");
    abortSessionRun("abort");
    removeAgent("abort");
    abortSessionRun("abort");
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("stops on a provider mismatch without trying other workspace or hosted keys", async () => {
    const { agent } = await getOrCreateAgent(request("mismatch"));
    await expect(agent.getApiKey!("anthropic")).rejects.toThrow(/BYOK/);
    expect(findByokKeyForPiProvider).not.toHaveBeenCalled();
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it("leaves explicit Bedrock defaults to the native AWS credential chain", async () => {
    vi.mocked(fetchProviderConfig).mockResolvedValueOnce({
      ...byok,
      adapter: "amazon-bedrock",
      baseUrl: null,
      key: BEDROCK_USE_DEFAULT_CREDENTIALS,
    });
    const { agent } = await getOrCreateAgent(request("bedrock"));
    expect(agent.state.model.api).toBe("bedrock-converse-stream");
    expect(await agent.getApiKey!("amazon-bedrock")).toBeUndefined();
    await expect(agent.getApiKey!("openai")).rejects.toThrow(/BYOK/);
    expect(findByokKeyForPiProvider).not.toHaveBeenCalled();
    expect(getEnvApiKey).not.toHaveBeenCalled();
  });

  it("uses hosted credentials only for a system model", async () => {
    const { agent } = await getOrCreateAgent({
      ...request("system"),
      source: ModelSource.SYSTEM,
      model: "gpt-5",
    });
    expect(await agent.getApiKey!(agent.state.model.provider)).toBe("hosted-key");
    vi.mocked(getEnvApiKey).mockReturnValueOnce(undefined);
    expect(await agent.getApiKey!(agent.state.model.provider)).toBeUndefined();
    expect(fetchProviderConfig).not.toHaveBeenCalled();
    expect(findByokKeyForPiProvider).not.toHaveBeenCalled();
  });
});
