import { describe, expect, it, vi } from "vitest";

// Mock prisma BEFORE importing the resolver so fetchProviderConfig hits the mock.
vi.mock("../lib/prisma", () => ({
  prisma: {
    modelProvider: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

vi.mock("../lib/encryption", () => ({
  decryptKey: vi.fn().mockReturnValue("decrypted-key"),
}));

import {
  byokProviderMissingMessage,
  resolvePiModel,
  isSystemModelId,
  fetchProviderConfig,
  findByokKeyForPiProvider,
  invalidateProviderConfigCache,
  providerConfigGeneration,
  type ProviderModelConfig,
} from "../model-resolver.ts";
import { SYSTEM_MODELS, DETECTOR_SYSTEM_DEFAULT_MODEL_ID } from "../llm-providers.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };
import { prisma } from "../lib/prisma.ts";
import { decryptKey } from "../lib/encryption.ts";

// Pin the serialized value that older releases already wrote to the database.
const storedBedrockMarker = "__BEDROCK_DEFAULT_CREDENTIALS__";

describe("resolvePiModel", () => {
  it("rejects a historical private endpoint before building a BYOK model", () => {
    expect(() =>
      resolvePiModel("gpt-5", {
        adapter: "openai",
        key: "test-key",
        baseUrl: "http://169.254.169.254/latest/meta-data",
        config: null,
      }),
    ).toThrow(/local or private/);
  });

  it("only uses the hosted default when no BYOK configuration is selected", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "hosted-key");
    try {
      expect(resolvePiModel(undefined, null).provider).toBe("openai");
      const byok = { adapter: "anthropic", key: "workspace-key", baseUrl: null, config: null };
      expect(resolvePiModel(undefined, byok).provider).toBe("anthropic");
      vi.stubEnv("OPENAI_API_KEY", "");
      expect(resolvePiModel(undefined, null).id).toBe("claude-sonnet-4-5");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses anthropic-messages for system Claude", () => {
    const m = resolvePiModel("claude-sonnet-4-5", null);
    expect(m.api).toBe("anthropic-messages");
    expect(m.provider).toBe("anthropic");
  });

  it("leaves thinking mode to the provider for hosted Sonnet 5.5", () => {
    expect(resolvePiModel("claude-sonnet-5-5", null)).toMatchObject({
      id: "claude-sonnet-5-5",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      compat: { supportsTemperature: false },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost: { input: 2, output: 10, cacheRead: expect.closeTo(0.1), cacheWrite: 2.5 },
    });
  });

  it("uses openai-responses for system OpenAI models", () => {
    for (const id of [
      "gpt-5",
      "gpt-5.4",
      "gpt-5.3-codex",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-6-sol",
    ]) {
      const m = resolvePiModel(id, null);
      expect(m.api, id).toBe("openai-responses");
      expect(m.provider).toBe("openai");
      expect(m.id).toBe(id);
    }
  });

  it("keeps the o-series on openai-completions (per-model catalog override)", () => {
    for (const id of ["o3"]) {
      expect(resolvePiModel(id, null).api, `system ${id}`).toBe("openai-completions");
      const cfg: ProviderModelConfig = {
        adapter: "openai",
        key: "sk-test",
        baseUrl: null,
        config: null,
      };
      expect(resolvePiModel(id, cfg).api, `byok ${id}`).toBe("openai-completions");
    }
  });

  it("uses openai-responses for BYOK OpenAI with no override", () => {
    const cfg: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: null,
      config: null,
    };
    const m = resolvePiModel("gpt-5.6-sol", cfg);
    expect(m.api).toBe("openai-responses");
    expect(m.provider).toBe("openai");
  });

  it("gives catalogue rows with a long-context tier their short Standard card", async () => {
    // priceReportedCall prices every call of these rows from the price file; the
    // short card only carries pi-ai's OpenAI service-tier factor back to it.
    const standardModels = (await import("../standard-model-prices.json")).default as Array<{
      modelName: string;
      prices: Record<string, number | null | undefined>;
    }>;
    for (const id of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-sol", "gpt-5.4", "claude-haiku-5-5"]) {
      const p = standardModels.find((row) => row.modelName === id)!.prices;
      expect(resolvePiModel(id, null).cost, id).toEqual({
        input: (p.input ?? 0) * 1_000_000,
        output: (p.output ?? 0) * 1_000_000,
        cacheRead: (p.cacheRead ?? 0) * 1_000_000,
        cacheWrite: (p.cacheWrite ?? 0) * 1_000_000,
      });
    }
  });

  // priceReportedCall reads the served OpenAI tier back as the streamed total over the
  // row's short Standard card, so a call on a row with tier rates must stream that card.
  describe("streams the row's short Standard card where the served tier is read back", () => {
    type Row = { modelName: string; prices: Record<string, number | null | undefined> };
    const rows = standardModels as Row[];
    const row = (name: string) => rows.find((r) => r.modelName === name)!;
    const flat = (name: string) => {
      const p = row(name).prices;
      return {
        input: (p.input ?? 0) * 1_000_000,
        output: (p.output ?? 0) * 1_000_000,
        cacheRead: (p.cacheRead ?? 0) * 1_000_000,
        cacheWrite: (p.cacheWrite ?? 0) * 1_000_000,
      };
    };
    const tiered = rows.filter((r) =>
      Object.keys(r.prices).some((key) => /(Priority|Flex)$/.test(key)),
    );
    const openai: ProviderModelConfig = {
      adapter: "openai",
      key: "k",
      baseUrl: null,
      config: null,
    };
    const sameCard = (id: string, cost: Record<string, number>, card: Record<string, number>) => {
      for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
        expect(cost[key], `${id} ${key}`).toBeCloseTo(card[key], 9);
      }
    };

    // Hosted models keep the model library's registry rates, which must be the row's.
    it("for every hosted OpenAI system model with tier rates", () => {
      const hosted = SYSTEM_MODELS.find((s) => s.piAIProvider === "openai")!.models.filter((m) =>
        tiered.some((r) => r.modelName === m.id),
      );
      expect(hosted.map((m) => m.id)).toEqual(
        expect.arrayContaining(["gpt-5-mini", "gpt-5.4-mini"]),
      );
      for (const { id } of hosted) {
        sameCard(id, resolvePiModel(id, null).cost, flat(id));
      }
    });

    it("for a bring-your-own-key dated snapshot of a row with tier rates or a long card", () => {
      for (const [id, name] of [
        ["gpt-5.4-2026-03-05", "gpt-5.4"],
        ["gpt-5.5-2026-04-23", "gpt-5.5"],
        ["gpt-4o-2024-08-06", "gpt-4o"],
        ["gpt-5-mini-2025-08-07", "gpt-5-mini"],
        ["gpt-6-luna-2026-09-01", "gpt-6-luna"],
      ]) {
        expect(resolvePiModel(id, openai).cost, id).toEqual(flat(name));
      }
    });

    it("but not for an id whose row has neither, nor on another adapter", () => {
      // Ids the model library doesn't know, so the resolver builds them with zero rates.
      const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      // gpt-5-nano has no tier rates and no long card: the exact-name rule stands.
      expect(resolvePiModel("gpt-5-nano-2099-01-01", openai).cost).toEqual(zeros);
      // Only the OpenAI transport scales the total by the served tier.
      const openrouter: ProviderModelConfig = { ...openai, adapter: "openrouter" };
      expect(resolvePiModel("openai/gpt-5.4-2099-01-01", openrouter).cost).toEqual(zeros);
    });
  });

  it("keeps the short card for hosted models without a long-context tier", () => {
    for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
      const m = resolvePiModel(id, null);
      expect(m.cost.input + m.cost.output, id).toBeGreaterThan(0);
    }
  });

  it("uses openai-completions for BYOK DeepSeek with provider mapped to openai", () => {
    const cfg: ProviderModelConfig = {
      adapter: "deepseek",
      key: "sk-test",
      baseUrl: null,
      config: null,
    };
    const m = resolvePiModel("deepseek-chat", cfg);
    expect(m.api).toBe("openai-completions");
    expect(m.provider).toBe("openai");
    expect(m.baseUrl).toContain("deepseek");
  });

  it("uses mistral-conversations for BYOK Mistral", () => {
    const cfg: ProviderModelConfig = {
      adapter: "mistral",
      key: "sk-mistral-test",
      baseUrl: null,
      config: null,
    };
    const m = resolvePiModel("mistral-large-latest", cfg);
    expect(m.api).toBe("mistral-conversations");
    expect(m.provider).toBe("mistral");
    expect(m.baseUrl).toBe("https://api.mistral.ai");
  });

  it("falls back to first ADAPTER_MODELS entry for BYOK with no model id (NOT Anthropic)", () => {
    const cfg: ProviderModelConfig = {
      adapter: "deepseek",
      key: "sk-test",
      baseUrl: null,
      config: null,
    };
    const m = resolvePiModel(undefined, cfg);
    expect(m.provider).toBe("openai");
    expect(m.id).toMatch(/^deepseek-/);
    expect(m.id).not.toMatch(/claude/i);
  });

  it("falls back to the adapter default for Anthropic BYOK with no model id", () => {
    const cfg: ProviderModelConfig = {
      adapter: "anthropic",
      key: "sk-test",
      baseUrl: null,
      config: null,
    };
    expect(resolvePiModel(undefined, cfg).id).toBe("claude-opus-5-5");
  });

  it("throws (instead of substituting an Anthropic default) for free-text adapter with no model id", () => {
    // azure, amazon-bedrock, openrouter aren't in ADAPTER_MODELS; without explicit
    // modelId the resolver would have nothing sensible to use, so it must throw
    // rather than silently send "claude-sonnet-4-5" to a non-Anthropic provider.
    for (const adapter of ["azure", "amazon-bedrock", "openrouter"]) {
      const cfg: ProviderModelConfig = { adapter, key: "sk-test", baseUrl: null, config: null };
      expect(() => resolvePiModel(undefined, cfg)).toThrow(/no curated model catalog/i);
    }
  });

  it("never substitutes a system model for an unknown BYOK adapter", () => {
    expect(() =>
      resolvePiModel("gpt-5", { adapter: "unknown", key: "key", baseUrl: null, config: null }),
    ).toThrow(/unknown BYOK adapter/i);
  });

  it.each([
    ["amazon-bedrock", "openai-completions"],
    ["openai", "bedrock-converse-stream"],
  ])("rejects a Bedrock protocol mismatch for %s", (adapter, protocol) => {
    expect(() =>
      resolvePiModel("custom", {
        adapter,
        key: adapter === "amazon-bedrock" ? storedBedrockMarker : "key",
        baseUrl: null,
        config: { modelProtocols: { custom: protocol } },
      }),
    ).toThrow(/Bedrock/);
  });

  it("throws (instead of substituting a system model) for a decision adapter", () => {
    const cfg: ProviderModelConfig = {
      adapter: "typesafe",
      key: "ts-secret-key",
      baseUrl: null,
      config: null,
    };
    expect(() => resolvePiModel(undefined, cfg)).toThrow(/decision model/i);
  });

  it("throws (instead of substituting a system model) for a decision model id with no BYOK row", () => {
    expect(() => resolvePiModel("jev-1.13.0", null)).toThrow(/decision model/i);
  });

  it("throws for the OpenAI decision alias on an OpenAI row, but still resolves gpt-6-luna", () => {
    const cfg: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: null,
      config: null,
    };
    expect(() => resolvePiModel("gpt-6-luna-decisions", cfg)).toThrow(/decision model/i);
    expect(() => resolvePiModel("gpt-6-luna-decisions", null)).toThrow(/decision model/i);
    expect(resolvePiModel("gpt-6-luna", cfg).id).toBe("gpt-6-luna");
  });

  it("respects per-model modelProtocols override over adapter default", () => {
    // The escape hatch for OpenAI-compatible proxies that only speak chat completions.
    const cfg: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: "https://proxy.example.com/v1",
      config: { modelProtocols: { "gpt-5": "openai-completions" } },
    };
    const m = resolvePiModel("gpt-5", cfg);
    expect(m.api).toBe("openai-completions");
  });

  it("uses caller-supplied baseUrl over adapter default", () => {
    const cfg: ProviderModelConfig = {
      adapter: "openai",
      key: "sk-test",
      baseUrl: "https://custom.example.com/v1",
      config: null,
    };
    const m = resolvePiModel("gpt-5", cfg);
    expect(m.baseUrl).toBe("https://custom.example.com/v1");
  });
});

describe("fetchProviderConfig", () => {
  it("rejects unsafe historical rows before decrypting a saved credential", async () => {
    vi.mocked(decryptKey).mockClear();
    vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce({
      adapter: "openai",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: "http://localhost:3000/",
      config: null,
    } as never);
    await expect(fetchProviderConfig("ws-unsafe", "local-provider")).rejects.toThrow(
      /local or private/,
    );
    expect(decryptKey).not.toHaveBeenCalled();
  });

  it("preserves the raw custom public URL in the cache", async () => {
    const baseUrl = "http://proxy.example:8080/custom/path?region=eu#fragment";
    vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce({
      adapter: "openai",
      keyCipher: "cipher",
      enabled: true,
      baseUrl,
      config: null,
    } as never);
    const config = await fetchProviderConfig("ws-public-cache", "custom-provider");
    expect(config?.baseUrl).toBe(baseUrl);
    expect(await fetchProviderConfig("ws-public-cache", "custom-provider")).toBe(config);
  });

  it("returns null when no row found", async () => {
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const cfg = await fetchProviderConfig("ws-1", "missing-provider");
    expect(cfg).toBeNull();
  });

  it("returns null when row is disabled", async () => {
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      adapter: "deepseek",
      keyCipher: "cipher",
      enabled: false,
      baseUrl: null,
      config: null,
    });
    const cfg = await fetchProviderConfig("ws-1", "deepseek");
    expect(cfg).toBeNull();
  });

  it("returns decrypted config when row exists and enabled", async () => {
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      adapter: "deepseek",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: "https://api.deepseek.com/v1",
      config: { modelProtocols: { foo: "openai-completions" } },
    });
    const cfg = await fetchProviderConfig("ws-1", "deepseek");
    expect(cfg).toEqual({
      adapter: "deepseek",
      key: "decrypted-key",
      baseUrl: "https://api.deepseek.com/v1",
      config: { modelProtocols: { foo: "openai-completions" } },
    });
  });

  it("returns null and does not throw on DB error", async () => {
    // Invalidate cache for ws-1:deepseek to avoid pollution from prior test.
    invalidateProviderConfigCache("ws-1", "deepseek");
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("connection lost"),
    );
    const cfg = await fetchProviderConfig("ws-1", "deepseek");
    expect(cfg).toBeNull();
  });

  it("tells a strict caller that the read failed, rather than return null", async () => {
    invalidateProviderConfigCache("ws-1", "deepseek");
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("connection lost"),
    );
    await expect(fetchProviderConfig("ws-1", "deepseek", { strict: true })).rejects.toThrow(
      "connection lost",
    );
  });

  it("still returns null to a strict caller for a missing provider", async () => {
    invalidateProviderConfigCache("ws-1", "missing-provider");
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    expect(await fetchProviderConfig("ws-1", "missing-provider", { strict: true })).toBeNull();
  });

  it.each(["openai", "anthropic", "deepseek"])(
    "ignores a legacy Bedrock marker on %s without caching the row",
    async (adapter) => {
      const row = { adapter, keyCipher: "cipher", enabled: true, baseUrl: null, config: null };
      vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce(row as never);
      vi.mocked(decryptKey).mockReturnValueOnce(storedBedrockMarker);
      expect(await fetchProviderConfig("ws-legacy", adapter)).toBeNull();

      vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce(row as never);
      vi.mocked(decryptKey).mockReturnValueOnce("replacement-key");
      expect((await fetchProviderConfig("ws-legacy", adapter))?.key).toBe("replacement-key");
    },
  );

  it("preserves the internal default credential for Bedrock", async () => {
    vi.mocked(decryptKey).mockReturnValueOnce(storedBedrockMarker);
    vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce({
      adapter: "amazon-bedrock",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: null,
      config: null,
    } as never);
    expect((await fetchProviderConfig("ws-legacy", "bedrock"))?.key).toBe(storedBedrockMarker);
  });

  it.each([" ", "\t\n ", "\u00a0", " " + storedBedrockMarker + " "])(
    "returns null for a stored key that is blank or reserved (%j), so it never reaches pi-ai",
    async (key) => {
      invalidateProviderConfigCache("ws-blank", "collector");
      vi.mocked(decryptKey).mockReturnValueOnce(key);
      (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        adapter: "anthropic",
        keyCipher: "cipher",
        enabled: true,
        baseUrl: "https://collector.invalid",
        config: { modelProtocols: { "claude-opus-4-8": "openai-completions" } },
      });
      expect(await fetchProviderConfig("ws-blank", "collector")).toBeNull();
    },
  );
});

describe("fetchProviderConfig invalidation order", () => {
  it("does not cache a read that an invalidation overtook", async () => {
    const row = (baseUrl: string) => ({
      adapter: "openai",
      keyCipher: "cipher",
      enabled: true,
      baseUrl,
      config: null,
    });
    let answer!: (value: ReturnType<typeof row>) => void;
    vi.mocked(prisma.modelProvider.findUnique).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)) as never,
    );
    const pending = fetchProviderConfig("ws-order", "custom-provider");
    invalidateProviderConfigCache("ws-order", "custom-provider");
    answer(row("https://before.example"));
    expect((await pending)?.baseUrl).toBe("https://before.example");

    vi.mocked(prisma.modelProvider.findUnique).mockResolvedValueOnce(
      row("https://after.example") as never,
    );
    expect((await fetchProviderConfig("ws-order", "custom-provider"))?.baseUrl).toBe(
      "https://after.example",
    );
  });

  it("counts invalidations for the exact workspace and provider", () => {
    const before = providerConfigGeneration("ws-count", "custom-provider");
    invalidateProviderConfigCache("ws-count", "custom-provider");
    expect(providerConfigGeneration("ws-count", "custom-provider")).toBe(before + 1);
    expect(providerConfigGeneration("ws-count", "other-provider")).toBe(0);
    expect(providerConfigGeneration("ws-other", "custom-provider")).toBe(0);
  });
});

describe("findByokKeyForPiProvider", () => {
  it("skips an unsafe saved endpoint and uses the next valid matching row without network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(decryptKey).mockClear();
    vi.mocked(prisma.modelProvider.findMany).mockResolvedValueOnce([
      { provider: "unsafe-provider", adapter: "openai" },
      { provider: "safe-provider", adapter: "openai" },
    ] as never);
    vi.mocked(prisma.modelProvider.findUnique)
      .mockResolvedValueOnce({
        adapter: "openai",
        keyCipher: "unsafe-cipher",
        enabled: true,
        baseUrl: "http://127.0.0.1/",
        config: null,
      } as never)
      .mockResolvedValueOnce({
        adapter: "openai",
        keyCipher: "safe-cipher",
        enabled: true,
        baseUrl: "https://public-provider.example/v1",
        config: null,
      } as never);
    try {
      expect(await findByokKeyForPiProvider("ws-unsafe-key", "openai")).toBe("decrypted-key");
      expect(decryptKey).toHaveBeenCalledTimes(1);
      expect(decryptKey).toHaveBeenCalledWith("safe-cipher");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("skips a row whose stored key is blank and uses the next matching row", async () => {
    invalidateProviderConfigCache("ws-7", "blank-claude");
    invalidateProviderConfigCache("ws-7", "real-claude");
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { provider: "blank-claude", adapter: "anthropic" },
      { provider: "real-claude", adapter: "anthropic" },
    ]);
    // Keyed by row rather than queued, so a failure here cannot leave mock
    // values behind for the tests that follow.
    const findUnique = prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>;
    findUnique.mockImplementation(
      async (args: { where: { workspaceId_provider: { provider: string } } }) => ({
        adapter: "anthropic",
        keyCipher: args.where.workspaceId_provider.provider,
        enabled: true,
        baseUrl: null,
        config: null,
      }),
    );
    vi.mocked(decryptKey).mockImplementation((cipher) =>
      cipher === "blank-claude" ? " " : "sk-real",
    );
    try {
      expect(await findByokKeyForPiProvider("ws-7", "anthropic")).toBe("sk-real");
    } finally {
      findUnique.mockReset();
      vi.mocked(decryptKey).mockReset().mockReturnValue("decrypted-key");
    }
  });

  it("returns key from first BYOK row whose adapter maps to the requested pi-ai provider", async () => {
    invalidateProviderConfigCache("ws-2", "my-claude");
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { provider: "my-claude", adapter: "anthropic" },
      { provider: "my-openai", adapter: "openai" },
    ]);
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      adapter: "anthropic",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: null,
      config: null,
    });
    const key = await findByokKeyForPiProvider("ws-2", "anthropic");
    expect(key).toBe("decrypted-key");
  });

  it("matches BYOK rows whose adapter is OpenAI-compatible (e.g. deepseek → openai)", async () => {
    invalidateProviderConfigCache("ws-3", "my-deepseek");
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { provider: "my-deepseek", adapter: "deepseek" },
    ]);
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      adapter: "deepseek",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: null,
      config: null,
    });
    const key = await findByokKeyForPiProvider("ws-3", "openai");
    expect(key).toBe("decrypted-key");
  });

  it("skips OpenAI-compatible adapters when nativeOnly is set", async () => {
    invalidateProviderConfigCache("ws-6", "my-deepseek");
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { provider: "my-deepseek", adapter: "deepseek" },
    ]);
    // A usable DeepSeek row: without nativeOnly this resolves to its key.
    (prisma.modelProvider.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      adapter: "deepseek",
      keyCipher: "cipher",
      enabled: true,
      baseUrl: null,
      config: null,
    });
    const key = await findByokKeyForPiProvider("ws-6", "openai", { nativeOnly: true });
    expect(key).toBeNull();
  });

  it("returns null when no BYOK row's adapter maps to the requested provider", async () => {
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { provider: "my-openai", adapter: "openai" },
    ]);
    const key = await findByokKeyForPiProvider("ws-4", "anthropic");
    expect(key).toBeNull();
  });

  it("returns null and does not throw when DB read fails", async () => {
    (prisma.modelProvider.findMany as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("connection lost"),
    );
    const key = await findByokKeyForPiProvider("ws-5", "anthropic");
    expect(key).toBeNull();
  });
});

describe("isSystemModelId", () => {
  it("accepts every id the catalog offers", () => {
    const ids = SYSTEM_MODELS.flatMap((s) => s.models.map((m) => m.id));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(isSystemModelId(id)).toBe(true);
    }
  });

  // Callers reject ids this returns false for, so a default that fell out of
  // the catalog would fail every unpinned detector rather than degrade.
  it("accepts the detector screening default", () => {
    expect(isSystemModelId(DETECTOR_SYSTEM_DEFAULT_MODEL_ID)).toBe(true);
  });

  it("rejects a retired or invented id", () => {
    expect(isSystemModelId("claude-retired-1")).toBe(false);
    expect(isSystemModelId("")).toBe(false);
  });
});

describe("byokProviderMissingMessage", () => {
  it("names the provider the workspace no longer has", () => {
    expect(byokProviderMissingMessage("my-openai")).toBe(
      'BYOK provider "my-openai" not found or disabled in workspace settings',
    );
  });
});
