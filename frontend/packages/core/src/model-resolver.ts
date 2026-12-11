/**
 * Glue between our workspace state (BYOK rows, adapter constants) and pi-ai's
 * `Model<Api>` type. Used by both the agent (RCA) and the detector sandbox eval.
 *
 * Two responsibilities here:
 *   1. Resolve a pi-ai `Model<Api>` for a request — `resolvePiModel`,
 *      `buildFallbackModel`, `getDefaultSystemModel`. We do NOT define our own
 *      model abstraction; we construct pi-ai's type with the right `api`
 *      protocol, `baseUrl`, etc., based on `ADAPTER_API_PROTOCOL` /
 *      `ADAPTER_DEFAULT_BASE_URL` + per-model and BYOK `modelProtocols` overrides.
 *   2. Look up workspace BYOK config from Postgres — `fetchProviderConfig`,
 *      `findByokKeyForPiProvider`, `invalidateProviderConfigCache`. The two halves
 *      live together because resolvePiModel takes the BYOK config that
 *      fetchProviderConfig produces; splitting them would just create churn.
 */
import { getModel } from "@earendil-works/pi-ai/compat";
import type { Api, Model } from "@earendil-works/pi-ai";
import { prisma } from "./lib/prisma.ts";
import { decryptKey } from "./lib/encryption.ts";
import standardModels from "./standard-model-prices.json" with { type: "json" };
import {
  SYSTEM_MODELS,
  PROVIDER_PRIORITY,
  ADAPTER_TO_PI_AI,
  ADAPTER_DEFAULT_BASE_URL,
  ADAPTER_MODELS,
  defaultAdapterModel,
  defaultApiProtocol,
  isDecisionAdapter,
  isDecisionModelId,
  type LLMAdapter,
} from "./llm-providers.ts";

/** Workspace BYOK row (decrypted key). Same shape as agent's private ProviderConfig. */
export interface ProviderModelConfig {
  adapter: string;
  key: string;
  baseUrl: string | null;
  config: Record<string, unknown> | null;
}

// Build system model lookup from SYSTEM_MODELS.
// A model's own apiProtocol, when set, overrides the provider-level default.
const systemModelLookup = new Map<string, { piAIProvider: string; apiProtocol: string }>();
for (const sys of SYSTEM_MODELS) {
  for (const m of sys.models) {
    systemModelLookup.set(m.id, {
      piAIProvider: sys.piAIProvider,
      apiProtocol: m.apiProtocol || sys.apiProtocol,
    });
  }
}

/**
 * Whether `modelId` is one of the compiled-in system models. Lets callers
 * holding a *stored* id reject one that has left the catalog, which
 * `resolvePiModel` would otherwise answer with a substitute model.
 */
export function isSystemModelId(modelId: string): boolean {
  return systemModelLookup.has(modelId);
}

// These hosted models are absent from the pinned pi-ai registry.
type HostedFallback = Pick<Model<Api>, "contextWindow" | "reasoning" | "compat" | "headers">;
const openAIHostedFallback = { contextWindow: 1_050_000, reasoning: true };
// Omit legacy thinking modes and beta headers so Claude 5.5 uses adaptive thinking.
const anthropicAdaptiveHostedFallback = {
  contextWindow: 1_000_000,
  reasoning: false,
  headers: { "anthropic-beta": "" },
  compat: { supportsTemperature: false },
};
const hostedFallbacks: Partial<Record<string, HostedFallback>> = {
  "gpt-5.6-sol": openAIHostedFallback,
  "gpt-5.6-terra": openAIHostedFallback,
  "gpt-6-sol": openAIHostedFallback,
  "claude-opus-5-5": anthropicAdaptiveHostedFallback,
  "claude-sonnet-5-5": anthropicAdaptiveHostedFallback,
};

/**
 * Build a pi-ai Model object with the correct `api` protocol while preserving
 * pi-ai registry data (pricing, context window) when available.
 * Falls back to a manual object for models not in the registry.
 */
const DEFAULT_CUSTOM_MODEL_MAX_TOKENS = 8_192;

/** Known hostname -> pi-ai catalog provider mapping when repurposing generic OpenAI-compatible adapters. */
const HOST_CATALOG_PROVIDER: Array<[string, string]> = [
  ["api.groq.com", "groq"],
  ["api.together.ai", "together"],
  ["api.together.xyz", "together"],
  ["api.cerebras.ai", "cerebras"],
  ["api.x.ai", "xai"],
  ["integrate.api.nvidia.com", "nvidia"],
];

function parseHostname(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isOpenRouterBaseUrl(baseUrl: string): boolean {
  const host = parseHostname(baseUrl);
  if (host) {
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  }
  return baseUrl.toLowerCase().includes("openrouter.ai");
}

function resolveCatalogProvider(piAIProvider: string, baseUrl?: string): string | null {
  if (piAIProvider === "openrouter" && baseUrl && !isOpenRouterBaseUrl(baseUrl)) {
    const host = parseHostname(baseUrl);
    if (host) {
      for (const [knownHost, catalog] of HOST_CATALOG_PROVIDER) {
        if (host === knownHost || host.endsWith(`.${knownHost}`)) {
          return catalog;
        }
      }
    }
    // Custom OpenAI-compatible endpoint (Ollama, vLLM, LiteLLM, etc.): skip OpenRouter's
    // catalog so OpenRouter-only metadata (`reasoning: true`, routing/pricing) does not leak.
    return null;
  }
  return piAIProvider;
}

function inferThinkingFormatForCustomBaseUrl(
  baseUrl: string,
): "openai" | "deepseek" | "zai" | "together" | "ant-ling" {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("deepseek.com")) return "deepseek";
  if (lower.includes("api.z.ai") || lower.includes("open.bigmodel.cn")) return "zai";
  if (lower.includes("api.together.ai") || lower.includes("api.together.xyz")) return "together";
  if (lower.includes("api.ant-ling.com")) return "ant-ling";
  return "openai";
}

function buildFallbackModel(
  modelId: string,
  apiProtocol: string,
  provider: string,
  hostedFallback?: HostedFallback,
  catalogProvider: string | null = provider,
): Model<Api> {
  // pi-ai's getModel is typed to known provider IDs; BYOK adapter→provider maps
  // (e.g. deepseek → openai) are valid lookups. Skip when catalogProvider is null
  // (e.g. OpenRouter adapter pointed at a custom non-OpenRouter baseUrl).
  const registryModel = catalogProvider
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getModel(catalogProvider as any, modelId as any)
    : undefined;
  if (registryModel) {
    return { ...registryModel, api: apiProtocol, provider } as Model<Api>;
  }
  // Standard prices are per token; pi-ai expects dollars per million tokens.
  const prices = hostedFallback
    ? standardModels.find((entry) => entry.modelName === modelId)?.prices
    : undefined;
  return {
    id: modelId,
    name: modelId,
    api: apiProtocol,
    provider,
    baseUrl: hostedFallback ? ADAPTER_DEFAULT_BASE_URL[provider] : "",
    reasoning: false,
    input: ["text", "image"] as ("text" | "image")[],
    cost: {
      input: (prices?.input ?? 0) * 1_000_000,
      output: (prices?.output ?? 0) * 1_000_000,
      cacheRead: (prices?.cacheRead ?? 0) * 1_000_000,
      cacheWrite: (prices?.cacheWrite ?? 0) * 1_000_000,
    },
    contextWindow: 200000,
    maxTokens: hostedFallback ? 128_000 : DEFAULT_CUSTOM_MODEL_MAX_TOKENS,
    ...hostedFallback,
  } as Model<Api>;
}

/** Pick the first available system model by provider priority (env-var present). */
function getDefaultSystemModel(): {
  modelId: string;
  piAIProvider: string;
  apiProtocol: string;
} | null {
  for (const adapter of PROVIDER_PRIORITY) {
    const sys = SYSTEM_MODELS.find((s) => s.piAIProvider === adapter && process.env[s.envVar]);
    if (sys && sys.models.length > 0) {
      return {
        modelId: sys.models[0].id,
        piAIProvider: sys.piAIProvider,
        apiProtocol: sys.models[0].apiProtocol || sys.apiProtocol,
      };
    }
  }
  return null;
}

/**
 * Build a pi-ai Model from a model id + optional BYOK provider config.
 *
 * Resolution order:
 *  1. BYOK: build from adapter config (don't trust pi-ai registry — it may
 *     assign a wrong API protocol for custom/BYOK models).
 *  2. System: use system model lookup with per-model protocol override.
 *  3. Unknown model: fall back to best available system model.
 */
export function resolvePiModel(
  modelId: string | undefined,
  providerConfig: ProviderModelConfig | null,
): Model<Api> {
  // A decision model id would otherwise fall through to a system model below.
  if (modelId && isDecisionModelId(modelId)) {
    throw new Error(`Model "${modelId}" is a decision model and cannot run as a chat model`);
  }
  const defaultSystemModel = !modelId ? getDefaultSystemModel() : null;
  const effectiveModelId = modelId || defaultSystemModel?.modelId || "claude-sonnet-4-5";

  // 1. BYOK
  if (providerConfig) {
    // A decision adapter has no chat model; falling through would silently run
    // a system model on the workspace's behalf.
    if (isDecisionAdapter(providerConfig.adapter)) {
      throw new Error(
        `BYOK adapter "${providerConfig.adapter}" is a decision model and cannot run as a chat model`,
      );
    }
    const piAIProvider = ADAPTER_TO_PI_AI[providerConfig.adapter];
    if (piAIProvider) {
      const modelProtocols = (providerConfig.config as Record<string, unknown>)?.modelProtocols as
        | Record<string, string>
        | undefined;

      // BYOK with no model id: use the adapter's default curated model so we
      // don't accidentally fall back to an Anthropic default for an OpenAI-
      // compatible BYOK row. For free-text adapters (azure, amazon-bedrock,
      // openrouter) the catalog is empty — caller MUST provide modelId, else
      // we'd silently send a wrong model name to that provider.
      const catalog = ADAPTER_MODELS[providerConfig.adapter as keyof typeof ADAPTER_MODELS];
      const fallbackModelId =
        modelId ||
        defaultAdapterModel(
          providerConfig.adapter as LLMAdapter,
          (catalog ?? []).map((m) => m.id),
        );
      if (!fallbackModelId) {
        throw new Error(
          `BYOK adapter "${providerConfig.adapter}" has no curated model catalog ` +
            `— detectionModel must be set explicitly`,
        );
      }

      // The BYOK row's `config.modelProtocols` (user-overridable per workspace)
      // wins over the catalog/adapter default the provider dialog displays.
      const apiProtocol =
        modelProtocols?.[fallbackModelId] ||
        defaultApiProtocol(providerConfig.adapter, fallbackModelId) ||
        "openai-completions";
      const baseUrl = providerConfig.baseUrl || ADAPTER_DEFAULT_BASE_URL[providerConfig.adapter];
      const catalogProvider = resolveCatalogProvider(piAIProvider, baseUrl);
      const model = buildFallbackModel(
        fallbackModelId,
        apiProtocol,
        piAIProvider,
        undefined,
        catalogProvider,
      );
      if (baseUrl) {
        (model as { baseUrl: string }).baseUrl = baseUrl;
      }
      if (
        piAIProvider === "openrouter" &&
        baseUrl &&
        !isOpenRouterBaseUrl(baseUrl) &&
        model.api === "openai-completions"
      ) {
        // pi-ai treats `provider === "openrouter"` as OpenRouter regardless of `baseUrl`,
        // emitting OpenRouter-only `reasoning: { effort }` and `developer` roles on `openai/*` ids.
        const openaiModel = model as Model<"openai-completions">;
        openaiModel.compat = {
          ...openaiModel.compat,
          thinkingFormat: inferThinkingFormatForCustomBaseUrl(baseUrl),
          supportsDeveloperRole: false,
          supportsStore: false,
        };
      }
      return model;
    }
  }

  // 2. System model with per-model protocol
  const sysInfo = systemModelLookup.get(effectiveModelId);
  if (sysInfo) {
    return buildFallbackModel(
      effectiveModelId,
      sysInfo.apiProtocol,
      sysInfo.piAIProvider,
      hostedFallbacks[effectiveModelId],
    );
  }

  // 3. Unknown — fall back
  if (defaultSystemModel) {
    return buildFallbackModel(
      defaultSystemModel.modelId,
      defaultSystemModel.apiProtocol,
      defaultSystemModel.piAIProvider,
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return getModel("anthropic" as any, "claude-sonnet-4-5" as any) as Model<Api>;
}

/** The user-facing error for a BYOK provider that fetchProviderConfig cannot resolve. */
export function byokProviderMissingMessage(providerName: string): string {
  return `BYOK provider "${providerName}" not found or disabled in workspace settings`;
}

const configCache = new Map<string, { config: ProviderModelConfig; expiresAt: number }>();
const CONFIG_CACHE_TTL_MS = 60_000;

/**
 * Resolve full BYOK provider config (decrypted key + adapter + baseUrl + config).
 * Cached for 60s. Returns null when row missing, disabled, its key is blank, or DB error.
 */
export async function fetchProviderConfig(
  workspaceId: string,
  providerName: string,
): Promise<ProviderModelConfig | null> {
  const cacheKey = `${workspaceId}:${providerName}`;
  const cached = configCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.config;
  }

  try {
    const row = await prisma.modelProvider.findUnique({
      where: { workspaceId_provider: { workspaceId, provider: providerName } },
      select: {
        adapter: true,
        keyCipher: true,
        enabled: true,
        baseUrl: true,
        config: true,
      },
    });

    if (row?.enabled && row.keyCipher) {
      const key = decryptKey(row.keyCipher);
      // A blank key must never reach pi-ai: it fills a blank key from this
      // process's environment, which holds the platform's own provider keys.
      if (!key.trim()) {
        console.warn(
          `[model-resolver] BYOK provider "${providerName}" in workspace ${workspaceId} has a blank key; ignoring it`,
        );
        return null;
      }
      const providerConfig: ProviderModelConfig = {
        adapter: row.adapter,
        key,
        baseUrl: row.baseUrl,
        config: row.config as Record<string, unknown> | null,
      };
      configCache.set(cacheKey, {
        config: providerConfig,
        expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
      });
      return providerConfig;
    }
  } catch (err) {
    console.error(`[model-resolver] Failed to fetch BYOK config for ${providerName}:`, err);
  }

  return null;
}

/** Invalidate cached BYOK config (call from provider create/update/delete handlers). */
export function invalidateProviderConfigCache(workspaceId: string, providerName: string): void {
  configCache.delete(`${workspaceId}:${providerName}`);
}

/**
 * Find any enabled BYOK key in the workspace whose adapter maps to `piProvider`.
 * First match wins (BYOK rows are workspace-unique by `provider` label, but may
 * share an adapter — order is determined by Prisma's default sort).
 *
 * `nativeOnly` skips OpenAI-compatible adapters (DeepSeek, xAI, …) that map to
 * "openai": their keys are only valid on their own base URL, so a caller that
 * calls the provider's own endpoint (a system model) must not pick them up.
 *
 * Returns null if no row matches, the row has no encrypted key, or the DB read fails.
 */
export async function findByokKeyForPiProvider(
  workspaceId: string,
  piProvider: string,
  opts: { nativeOnly?: boolean } = {},
): Promise<string | null> {
  try {
    const rows = await prisma.modelProvider.findMany({
      where: { workspaceId, enabled: true },
      select: { provider: true, adapter: true },
    });
    for (const row of rows) {
      const matches = opts.nativeOnly
        ? row.adapter === piProvider
        : ADAPTER_TO_PI_AI[row.adapter] === piProvider;
      if (matches) {
        const cfg = await fetchProviderConfig(workspaceId, row.provider);
        if (cfg) return cfg.key;
      }
    }
  } catch (err) {
    console.warn(`[model-resolver] BYOK key scan failed for piProvider="${piProvider}":`, err);
  }
  return null;
}
