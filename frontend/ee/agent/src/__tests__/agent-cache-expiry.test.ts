import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimRun, releaseRun } from "../run-stream.js";
import { ModelSource } from "@traceroot/core";
import { fetchProviderConfig } from "@traceroot/core/model-resolver";
import {
  getOrCreateAgent,
  removeAgent,
  abortSessionRun,
  invalidateProviderCache,
  ProviderUnavailableError,
  type AgentRunnerConfig,
} from "../agent.js";

const mocks = vi.hoisted(() => ({
  provider: { adapter: "anthropic", key: "key-a", baseUrl: "https://a.example", config: null } as {
    adapter: string;
    key: string;
    baseUrl: string;
    config: Record<string, unknown> | null;
  } | null,
  buildContext: vi.fn(async () => [{ role: "user", content: "stored history", timestamp: 1 }]),
  // The resolver's invalidation count, which the agent reads around a config read.
  generations: new Map<string, number>(),
}));
vi.mock("@traceroot/core", () => ({
  ADAPTER_TO_PI_AI: { anthropic: "anthropic" },
  BEDROCK_USE_DEFAULT_CREDENTIALS: "__bedrock_default__",
  ModelSource: { SYSTEM: "system", BYOK: "byok" },
}));
vi.mock("@traceroot/core/model-resolver", () => ({
  resolvePiModel: vi.fn((_model, config) => ({
    id: "test-model",
    provider: "anthropic",
    baseUrl: config?.baseUrl,
  })),
  fetchProviderConfig: vi.fn(async () => mocks.provider && { ...mocks.provider }),
  findByokKeyForPiProvider: vi.fn(async () => null),
  byokProviderMissingMessage: (providerName: string) =>
    `BYOK provider "${providerName}" not found or disabled in workspace settings`,
  invalidateProviderConfigCache: vi.fn((workspaceId: string, providerName: string) => {
    const key = `${workspaceId}:${providerName}`;
    mocks.generations.set(key, (mocks.generations.get(key) ?? 0) + 1);
  }),
  providerConfigGeneration: vi.fn(
    (workspaceId: string, providerName: string) =>
      mocks.generations.get(`${workspaceId}:${providerName}`) ?? 0,
  ),
}));
vi.mock("../session.js", () => ({
  SessionManager: class {
    buildContext = mocks.buildContext;
  },
}));

const sessions = new Set<string>();
function config(sessionId: string, byok = false): AgentRunnerConfig {
  sessions.add(sessionId);
  return {
    sessionId,
    projectId: "p",
    workspaceId: "w",
    userId: "u",
    systemPrompt: "test",
    tools: [],
    ...(byok ? { source: ModelSource.BYOK, providerName: "custom-provider" } : {}),
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  mocks.provider = {
    adapter: "anthropic",
    key: "key-a",
    baseUrl: "https://a.example",
    config: null,
  };
  mocks.buildContext.mockClear();
});
afterEach(() => {
  for (const id of sessions) {
    releaseRun(id);
    removeAgent(id);
  }
  sessions.clear();
  vi.useRealTimers();
});

describe("session agent cache expiry", () => {
  it("does not postpone provider revalidation when turns arrive within the interval", async () => {
    const c = config("frequent", true);
    await getOrCreateAgent(c);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(10_000);
      await getOrCreateAgent(c);
    }
    mocks.provider = { ...mocks.provider!, key: "rotated-key" };
    vi.advanceTimersByTime(10_000);
    expect(await (await getOrCreateAgent(c)).agent.getApiKey!("anthropic")).toBe("rotated-key");
  });
  it("revalidates unchanged config without reloading history or losing live tool context", async () => {
    const c = config("unchanged", true);
    const first = await getOrCreateAgent(c);
    const liveHistory = [
      ...first.agent.state.messages,
      {
        role: "toolResult" as const,
        toolCallId: "full-tool",
        toolName: "read",
        content: [{ type: "text" as const, text: "x".repeat(1_000) + "LIVE_TAIL" }],
        isError: false,
        timestamp: 1,
      },
    ];
    first.agent.state.messages = liveHistory;
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(60_000);
      const next = await getOrCreateAgent({ ...c, systemPrompt: "fresh prompt" });
      expect(next.agent).toBe(first.agent);
      expect(next.sessionManager).toBe(first.sessionManager);
      expect(next.agent.state.messages).toEqual(liveHistory);
      expect(next.agent.state.systemPrompt).toBe("fresh prompt");
    }
    expect(mocks.buildContext).toHaveBeenCalledTimes(1);
  });

  it("compares provider configuration by value including nested options", async () => {
    const c = config("options", true);
    mocks.provider = { ...mocks.provider!, config: { headers: { a: "1", b: "2" } } };
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(60_000);
    mocks.provider = { ...mocks.provider!, config: { headers: { b: "2", a: "1" } } };
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    vi.advanceTimersByTime(60_000);
    mocks.provider = { ...mocks.provider!, config: { headers: { a: "changed", b: "2" } } };
    expect((await getOrCreateAgent(c)).agent).not.toBe(first.agent);
    expect(mocks.buildContext).toHaveBeenCalledTimes(2);
  });

  it("invalidates the complete provider configuration when its adapter changes", async () => {
    const c = config("adapter", true);
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(60_000);
    mocks.provider = { ...mocks.provider!, adapter: "openai" };
    expect((await getOrCreateAgent(c)).agent).not.toBe(first.agent);
  });

  it.each([{ key: "key-b" }, { baseUrl: "https://other.example" }])(
    "rebuilds when an individual credential or endpoint changes: %j",
    async (change) => {
      const c = config("individual-change", true);
      const first = await getOrCreateAgent(c);
      vi.advanceTimersByTime(60_000);
      mocks.provider = { ...mocks.provider!, ...change };
      expect((await getOrCreateAgent(c)).agent).not.toBe(first.agent);
    },
  );

  it("refreshes a BYOK key and endpoint within a minute without an invalidation", async () => {
    const c = config("rotated", true);
    const first = await getOrCreateAgent(c);
    expect(await first.agent.getApiKey!("anthropic")).toBe("key-a");
    mocks.provider = { ...mocks.provider!, key: "key-b", baseUrl: "https://b.example" };
    vi.advanceTimersByTime(60_000);
    expect(claimRun(c.sessionId)).toBe(true);
    const second = await getOrCreateAgent(c);
    expect(await second.agent.getApiKey!("anthropic")).toBe("key-b");
    expect(second.agent.state.model?.baseUrl).toBe("https://b.example");
    expect(second.sessionManager).not.toBe(first.sessionManager);
    expect(second.agent.state.messages).toEqual([
      { role: "user", content: "stored history", timestamp: 1 },
    ]);
  });

  it("does not keep a disabled provider alive after the freshness bound", async () => {
    const c = config("disabled", true);
    await getOrCreateAgent(c);
    mocks.provider = null;
    vi.advanceTimersByTime(60_000);
    const refusal = getOrCreateAgent(c);
    await expect(refusal).rejects.toThrow("not found or disabled");
    // The messages route shows this one error's text to the user.
    await expect(refusal).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("keeps a live agent when its provider check fails, and checks again next turn", async () => {
    const c = config("check-failed", true);
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(60_000);
    vi.mocked(fetchProviderConfig).mockRejectedValueOnce(new Error("connection lost"));
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    const reads = vi.mocked(fetchProviderConfig).mock.calls.length;
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    expect(vi.mocked(fetchProviderConfig).mock.calls.length).toBe(reads + 1);
    expect(fetchProviderConfig).toHaveBeenLastCalledWith("w", "custom-provider", { strict: true });
  });

  it("stops using the last confirmed configuration five minutes after a check last worked", async () => {
    const c = config("check-failed-long", true);
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(4 * 60_000);
    vi.mocked(fetchProviderConfig).mockRejectedValueOnce(new Error("connection lost"));
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    vi.advanceTimersByTime(60_000);
    vi.mocked(fetchProviderConfig).mockRejectedValueOnce(new Error("connection lost"));
    const failed = getOrCreateAgent(c);
    await expect(failed).rejects.toThrow("connection lost");
    await expect(failed).rejects.not.toBeInstanceOf(ProviderUnavailableError);
    // Once a check works again, the unchanged agent and its history carry on.
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
  });

  it("applies the five-minute limit when a slow check fails, not when it started", async () => {
    const c = config("check-failed-slow", true);
    await getOrCreateAgent(c);
    vi.advanceTimersByTime(299_000);
    vi.mocked(fetchProviderConfig).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(4_000);
      throw new Error("connection lost");
    });
    const failed = getOrCreateAgent(c);
    await expect(failed).rejects.toThrow("connection lost");
    await expect(failed).rejects.not.toBeInstanceOf(ProviderUnavailableError);
  });

  it("fails the turn, without a provider refusal, when a check fails with no live agent", async () => {
    const c = config("check-failed-new", true);
    vi.mocked(fetchProviderConfig).mockRejectedValueOnce(new Error("connection lost"));
    const failed = getOrCreateAgent(c);
    await expect(failed).rejects.toThrow("connection lost");
    await expect(failed).rejects.not.toBeInstanceOf(ProviderUnavailableError);
  });

  it("fails the turn when a check fails right after the provider was changed", async () => {
    const c = config("check-failed-changed", true);
    expect(claimRun(c.sessionId)).toBe(true);
    await getOrCreateAgent(c);
    invalidateProviderCache("w", "custom-provider");
    releaseRun(c.sessionId);
    vi.mocked(fetchProviderConfig).mockRejectedValueOnce(new Error("connection lost"));
    await expect(getOrCreateAgent(c)).rejects.toThrow("connection lost");
  });

  it("releases idle agents and managers, then rebuilds persisted history", async () => {
    const c = config("idle");
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(30 * 60_000);
    const second = await getOrCreateAgent(c);
    expect(second.agent).not.toBe(first.agent);
    expect(second.sessionManager).not.toBe(first.sessionManager);
    expect(mocks.buildContext).toHaveBeenCalledTimes(2);
    expect(second.agent.state.messages[0]).toEqual({
      role: "user",
      content: "stored history",
      timestamp: 1,
    });
  });

  it("retains recently used agents until their idle deadline", async () => {
    const c = config("recent");
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(29 * 60_000);
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    vi.advanceTimersByTime(2 * 60_000);
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
  });

  it("starts the idle deadline when a claimed turn settles, including post-prompt work", async () => {
    const c = config("claimed-idle");
    expect(claimRun(c.sessionId)).toBe(true);
    const first = await getOrCreateAgent(c);
    const abort = vi.spyOn(first.agent, "abort");
    // The route owns this turn even before prompt starts or after it finishes.
    vi.advanceTimersByTime(40 * 60_000);
    abortSessionRun(c.sessionId);
    expect(abort).toHaveBeenCalledOnce();
    releaseRun(c.sessionId);
    vi.advanceTimersByTime(29 * 60_000);
    abortSessionRun(c.sessionId);
    expect(abort).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    abortSessionRun(c.sessionId);
    expect(abort).toHaveBeenCalledTimes(2);
    expect((await getOrCreateAgent(c)).agent).not.toBe(first.agent);
  });

  it("scopes provider invalidation to the exact workspace and provider", async () => {
    const c = config("isolated", true);
    const first = await getOrCreateAgent(c);
    invalidateProviderCache("other-workspace", "custom-provider");
    invalidateProviderCache("w", "provider");
    expect((await getOrCreateAgent(c)).agent).toBe(first.agent);
    invalidateProviderCache("w", "custom-provider");
    const second = await getOrCreateAgent(c);
    expect(second.agent).not.toBe(first.agent);
    expect(second.sessionManager).not.toBe(first.sessionManager);
  });

  it("keeps an active cached agent unchanged when another caller bypasses run admission", async () => {
    const c = config("already-streaming");
    const first = await getOrCreateAgent(c);
    first.agent.state.isStreaming = true;
    vi.advanceTimersByTime(40 * 60_000);
    await expect(getOrCreateAgent({ ...c, systemPrompt: "rival" })).rejects.toThrow(
      "active agent run",
    );
    expect(first.agent.state.systemPrompt).toBe("test");
    first.agent.state.isStreaming = false;
  });

  // The update is saved, then invalidated, while an earlier read is still pending.
  function holdNextRead() {
    const before = { ...mocks.provider! };
    let answer!: () => void;
    vi.mocked(fetchProviderConfig).mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(before))) as never,
    );
    return { answer: () => answer() };
  }
  function updateProvider(key: string) {
    mocks.provider = { ...mocks.provider!, key };
    invalidateProviderCache("w", "custom-provider");
  }

  it("keeps an invalidation that lands while a recheck is reading", async () => {
    const c = config("update-during-recheck", true);
    const first = await getOrCreateAgent(c);
    vi.advanceTimersByTime(60_000);
    expect(claimRun(c.sessionId)).toBe(true);
    const read = holdNextRead();
    const turn = getOrCreateAgent(c);
    updateProvider("key-b");
    read.answer();
    expect((await turn).agent).toBe(first.agent);
    releaseRun(c.sessionId);

    const next = await getOrCreateAgent(c);
    expect(await next.agent.getApiKey!("anthropic")).toBe("key-b");
  });

  it("renews a new agent built from a read that an update overtook", async () => {
    const c = config("update-during-first-read", true);
    expect(claimRun(c.sessionId)).toBe(true);
    const read = holdNextRead();
    const turn = getOrCreateAgent(c);
    updateProvider("key-b");
    read.answer();
    expect(await (await turn).agent.getApiKey!("anthropic")).toBe("key-a");
    releaseRun(c.sessionId);

    const next = await getOrCreateAgent(c);
    expect(await next.agent.getApiKey!("anthropic")).toBe("key-b");
  });

  it("preserves active agents for abort, including on provider invalidation", async () => {
    const c = config("active", true);
    const first = await getOrCreateAgent(c);
    first.agent.state.isStreaming = true;
    const abort = vi.spyOn(first.agent, "abort");
    expect(claimRun(c.sessionId)).toBe(true);
    vi.advanceTimersByTime(31 * 60_000);
    invalidateProviderCache("w", "custom-provider");
    abortSessionRun(c.sessionId);
    expect(abort).toHaveBeenCalledOnce();
    first.agent.state.isStreaming = false;
    releaseRun(c.sessionId);
    mocks.provider = { ...mocks.provider!, key: "key-b" };
    const second = await getOrCreateAgent(c);
    expect(second.agent).not.toBe(first.agent);
    expect(await second.agent.getApiKey!("anthropic")).toBe("key-b");
  });
});
