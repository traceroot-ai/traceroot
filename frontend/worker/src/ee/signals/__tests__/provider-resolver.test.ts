import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getEnvApiKey: vi.fn(),
  fetchProviderConfig: vi.fn(),
  findByokKeyForPiProvider: vi.fn(),
  isSystemModelId: vi.fn(() => false),
  resolvePiModel: vi.fn(
    (modelId: string | undefined, cfg: { adapter?: string; baseUrl?: string | null } | null) => ({
      id: modelId ?? "default-model",
      name: modelId ?? "default-model",
      api: cfg?.adapter === "anthropic" ? "anthropic-messages" : "openai-completions",
      provider: cfg?.adapter ?? "openai",
      baseUrl: cfg?.baseUrl ?? "",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    }),
  ),
}));

vi.mock("@earendil-works/pi-ai/compat", () => ({
  getEnvApiKey: mocks.getEnvApiKey,
}));
vi.mock("@traceroot/core/model-resolver", () => ({
  fetchProviderConfig: mocks.fetchProviderConfig,
  findByokKeyForPiProvider: mocks.findByokKeyForPiProvider,
  isSystemModelId: mocks.isSystemModelId,
  resolvePiModel: mocks.resolvePiModel,
}));

import { resolveSignalChatTarget, resolveSignalEmbeddingTarget } from "../provider-resolver.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getEnvApiKey.mockReturnValue(undefined);
  mocks.fetchProviderConfig.mockResolvedValue(null);
  mocks.findByokKeyForPiProvider.mockResolvedValue(null);
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "");
  vi.stubEnv("SIGNALS_EMBEDDING_BASE_URL", "");
  vi.stubEnv("SIGNALS_EMBEDDING_API_KEY", "");
  vi.stubEnv("SIGNALS_EMBEDDING_MODEL", "");
  vi.stubEnv("SIGNALS_LOCAL_EMBEDDING_MODEL", "");
  vi.stubEnv("SIGNALS_CHAT_MODEL", "");
  vi.stubEnv("SIGNALS_CHAT_PROVIDER", "");
  vi.stubEnv("SIGNALS_CHAT_API_KEY", "");
});

afterEach(() => vi.unstubAllEnvs());

describe("resolveSignalChatTarget", () => {
  it("resolves a Groq BYOK detector without requiring OPENAI_API_KEY", async () => {
    mocks.fetchProviderConfig.mockResolvedValueOnce({
      adapter: "openrouter",
      key: "gsk-test",
      baseUrl: "https://api.groq.com/openai/v1",
      config: null,
    });
    const target = await resolveSignalChatTarget({
      workspaceId: "ws1",
      projectId: "p1",
      detector: {
        detectionModel: "qwen/qwen3.8-27b",
        detectionProvider: "Groq",
        detectionSource: "byok",
      },
    });
    expect(target).not.toBeNull();
    expect(target?.apiKey).toBe("gsk-test");
    expect(target?.isByok).toBe(true);
    expect(target?.model.id).toBe("qwen/qwen3.8-27b");
    expect(target?.model.baseUrl).toBe("https://api.groq.com/openai/v1");
  });

  it("falls back to workspace BYOK provider using a peer detector model when the detector has none", async () => {
    mocks.fetchProviderConfig.mockResolvedValueOnce({
      adapter: "openrouter",
      key: "gsk-peer",
      baseUrl: "https://api.groq.com/openai/v1",
      config: null,
    });
    const db = {
      modelProvider: {
        findMany: vi.fn(async () => [
          { provider: "Groq", adapter: "openrouter", config: null, customModels: [] },
        ]),
      },
      detector: {
        findFirst: vi.fn(async () => ({ detectionModel: "qwen/qwen3.8-27b" })),
      },
    };
    const target = await resolveSignalChatTarget({
      db,
      workspaceId: "ws1",
      projectId: "p1",
      detector: { detectionSource: "system" },
    });
    expect(target?.model.id).toBe("qwen/qwen3.8-27b");
    expect(target?.apiKey).toBe("gsk-peer");
    expect(target?.isByok).toBe(true);
    expect(db.modelProvider.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws1", enabled: true },
      select: { provider: true, adapter: true, config: true, customModels: true },
    });
  });

  it("uses a provider custom model and continues to system fallback after a provider scan error", async () => {
    mocks.fetchProviderConfig.mockResolvedValueOnce({
      adapter: "openrouter",
      key: "custom-key",
      baseUrl: "https://openrouter.ai/api/v1",
      config: null,
    });
    const db = {
      modelProvider: {
        findMany: vi.fn(async () => [
          {
            provider: "My Router",
            adapter: "openrouter",
            config: null,
            customModels: ["custom-chat-model"],
          },
        ]),
      },
    };
    const customTarget = await resolveSignalChatTarget({ db, workspaceId: "ws1", projectId: "p1" });
    expect(customTarget?.model.id).toBe("custom-chat-model");

    vi.stubEnv("ANTHROPIC_API_KEY", "fallback-key");
    const fallback = await resolveSignalChatTarget({
      db: {
        modelProvider: { findMany: vi.fn().mockRejectedValue(new Error("database unavailable")) },
      },
      workspaceId: "ws1",
      projectId: "p1",
    });
    expect(fallback?.apiKey).toBe("fallback-key");
  });

  it("falls back to non-OpenAI system keys (e.g. ANTHROPIC_API_KEY)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const target = await resolveSignalChatTarget({
      workspaceId: "ws1",
      projectId: "p1",
    });
    expect(target).not.toBeNull();
    expect(target?.apiKey).toBe("sk-ant-test");
    expect(target?.model.id).toBe("claude-haiku-4-5");
    expect(target?.isByok).toBe(false);
  });
});

describe("resolveSignalEmbeddingTarget", () => {
  it("falls back to local Sentence Transformer when only Groq/chat BYOK or Anthropic exists", async () => {
    const db = {
      modelProvider: {
        findMany: vi.fn(async () => [
          { provider: "Groq", adapter: "openrouter", config: null, customModels: [] },
        ]),
      },
    };
    const target = await resolveSignalEmbeddingTarget(db, "ws1");
    expect(target).toEqual({
      kind: "local",
      model: "sentence-transformers/all-MiniLM-L6-v2",
    });
  });

  it("falls back to local embeddings when the workspace provider scan fails", async () => {
    const target = await resolveSignalEmbeddingTarget(
      {
        modelProvider: { findMany: vi.fn().mockRejectedValue(new Error("database unavailable")) },
      },
      "ws1",
    );
    expect(target.kind).toBe("local");
  });

  it("uses Gemini embeddings when a Google key is available without OpenAI", async () => {
    vi.stubEnv("GEMINI_API_KEY", "AIza-test");
    const target = await resolveSignalEmbeddingTarget(undefined, "ws1");
    expect(target).toEqual({
      kind: "gemini",
      apiKey: "AIza-test",
      model: "text-embedding-004",
      provider: "google",
      isByok: false,
    });
  });

  it("uses explicit custom OpenAI-compatible embedding URL when configured", async () => {
    vi.stubEnv("SIGNALS_EMBEDDING_BASE_URL", "http://ollama:11434/v1");
    vi.stubEnv("SIGNALS_EMBEDDING_MODEL", "nomic-embed-text");
    const target = await resolveSignalEmbeddingTarget(undefined, "ws1");
    expect(target).toEqual({
      kind: "openai",
      apiKey: "",
      baseUrl: "http://ollama:11434/v1",
      model: "nomic-embed-text",
      provider: "custom",
      isByok: false,
    });
  });
});
