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
import { assertPublicProviderUrl, InvalidProviderUrlError } from "./provider-url.ts";
import { hasTierRates, isRegionalProfileId, priceFileRow } from "./model-pricing/lookup.ts";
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
  BEDROCK_USE_DEFAULT_CREDENTIALS,
  LLMAdapter,
} from "./llm-providers.ts";

/** Workspace BYOK row (decrypted key). Same shape as agent's private ProviderConfig. */
export interface ProviderModelConfig {
  adapter: string;
  key: string;
  baseUrl: string | null;
  config: Record<string, unknown> | null;
}

/** A BYOK provider that cannot run as saved, or not on this service. The message is user-facing. */
export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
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
type HostedFallback = Pick<
  Model<Api>,
  "contextWindow" | "reasoning" | "compat" | "headers" | "thinkingLevelMap"
>;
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
// BYOK-only models absent from the pinned registry; "off" maps to effort "low" here.
const byokFallbacks: Partial<Record<string, HostedFallback>> = {
  "gpt-6.3-astra": { ...openAIHostedFallback, thinkingLevelMap: { off: "low" } },
};

function catalogHasLongContext(modelId: string): boolean {
  return (standardModels as Array<{ modelName: string; longContext?: unknown }>).some(
    (row) => row.modelName === modelId && row.longContext != null,
  );
}

/** Flat rates in dollars per million tokens, the shape of pi-ai's `model.cost`. */
type FlatCost = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** A catalogue row's flat (short, Standard) rates, per token, in pi-ai's $ per 1M. */
function flatCost(prices: Record<string, number | null | undefined>): FlatCost {
  return {
    input: (prices.input ?? 0) * 1_000_000,
    output: (prices.output ?? 0) * 1_000_000,
    cacheRead: (prices.cacheRead ?? 0) * 1_000_000,
    cacheWrite: (prices.cacheWrite ?? 0) * 1_000_000,
  };
}

/**
 * The exact catalogue row's flat (short, Standard) rates in dollars per million
 * tokens, as pi-ai expects. Undefined when no row has this name. For a row with a
 * long-context card or tier rates these rates also carry pi-ai's OpenAI service-tier
 * factor back: priceReportedCall reads the served tier from it and prices the call
 * from the price file (model-pricing/lookup.ts).
 */
function catalogRowCost(modelId: string): FlatCost | undefined {
  const row = (
    standardModels as Array<{
      modelName: string;
      regionalPremium?: number | null;
      prices: Record<string, number | null | undefined>;
    }>
  ).find((entry) => entry.modelName === modelId);
  if (!row) return undefined;
  // A regional profile row (us.…, in.…) holds the global card plus regionalPremium, as
  // the price lookup applies it. A bare-name row keeps its card: the premium is for
  // the regional IDs its pattern also matches.
  const premium = row.regionalPremium && isRegionalProfileId(modelId) ? row.regionalPremium : 1;
  const cost = flatCost(row.prices);
  return {
    input: cost.input * premium,
    output: cost.output * premium,
    cacheRead: cost.cacheRead * premium,
    cacheWrite: cost.cacheWrite * premium,
  };
}

/**
 * For an id with no row of its own, such as the dated snapshot gpt-5.4-2026-03-05, the
 * flat rates of the row its pattern matches, when priceReportedCall reads the served
 * tier back from that row's streamed total or reprices the row's calls: a row with
 * tier rates or a long-context card. Other ids keep the exact-name rule.
 */
function matchedTierRowCost(modelId: string): FlatCost | undefined {
  const row = priceFileRow(modelId);
  if (!row || !(hasTierRates(row) || row.longContext != null)) return undefined;
  return flatCost(row.prices);
}

/**
 * Build a pi-ai Model object with the correct `api` protocol while preserving
 * pi-ai registry data (pricing, context window) when available.
 * Falls back to a manual object for models not in the registry.
 *
 * A catalogue row with a long-context tier carries its own short Standard card,
 * whatever pi-ai's registry says. priceReportedCall prices every call of such a
 * row from the price file, on the long card past the threshold, and reads the
 * served OpenAI tier back from the factor pi-ai multiplied this card by. Zero
 * rates would lose that factor.
 */
function buildFallbackModel(
  modelId: string,
  apiProtocol: string,
  provider: string,
  hostedFallback?: HostedFallback,
): Model<Api> {
  // pi-ai's getModel is typed to known provider IDs; BYOK adapter→provider maps
  // (e.g. deepseek → openai) are valid lookups.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registryModel = getModel(provider as any, modelId as any);
  if (registryModel) {
    const model = { ...registryModel, api: apiProtocol } as Model<Api>;
    if (catalogHasLongContext(modelId)) {
      (model as { cost: FlatCost }).cost = catalogRowCost(modelId)!;
    }
    return model;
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
    cost: catalogHasLongContext(modelId)
      ? catalogRowCost(modelId)!
      : {
          input: (prices?.input ?? 0) * 1_000_000,
          output: (prices?.output ?? 0) * 1_000_000,
          cacheRead: (prices?.cacheRead ?? 0) * 1_000_000,
          cacheWrite: (prices?.cacheWrite ?? 0) * 1_000_000,
        },
    contextWindow: 200000,
    maxTokens: hostedFallback ? 128_000 : 64_000,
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
    if (providerConfig.baseUrl) assertPublicProviderUrl(providerConfig.baseUrl);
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
      // pi-ai picks the transport by `api`, and bedrockCallOptions gives AWS
      // options only to an amazon-bedrock row, so the Bedrock protocol runs only
      // for amazon-bedrock rows, and they run only on it.
      if (
        (apiProtocol === "bedrock-converse-stream") !==
        (providerConfig.adapter === LLMAdapter.AMAZON_BEDROCK)
      ) {
        throw new ProviderConfigError(
          `API protocol "${apiProtocol}" is not available for BYOK adapter "${providerConfig.adapter}"`,
        );
      }
      if (providerConfig.adapter === LLMAdapter.AMAZON_BEDROCK) {
        assertBedrockModelInRowRegion(fallbackModelId, providerConfig);
      }
      const model = buildFallbackModel(
        fallbackModelId,
        apiProtocol,
        piAIProvider,
        providerConfig.adapter === "openai" ? byokFallbacks[fallbackModelId] : undefined,
      );
      // A BYOK model with a catalogue row carries that row's rates, not pi-ai's
      // registry rates, which can differ. Hosted models keep their rates: their
      // recorded cost is what overage billing charges. On OpenAI, whose transport
      // scales the total by the served tier, an id without a row of its own carries
      // its matched row's rates where the tier is read back from them.
      const rowCost =
        catalogRowCost(fallbackModelId) ??
        (providerConfig.adapter === "openai" ? matchedTierRowCost(fallbackModelId) : undefined);
      if (rowCost) {
        (model as { cost: FlatCost }).cost = rowCost;
      }
      const baseUrl = providerConfig.baseUrl || ADAPTER_DEFAULT_BASE_URL[providerConfig.adapter];
      if (baseUrl) {
        (model as { baseUrl: string }).baseUrl = baseUrl;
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

// pi-ai and the AWS SDK read these from the process when a call's `env` leaves
// them out, so a row's own keys are used only when the service sets neither.
// Each is tested the way they read it: a session token only when non-empty, a
// bearer token whenever it is defined, since the SDK then picks bearer auth
// even for an empty value.
function ambientAwsToken(): string | undefined {
  if (process.env.AWS_SESSION_TOKEN) return "AWS_SESSION_TOKEN";
  if ("AWS_BEARER_TOKEN_BEDROCK" in process.env) return "AWS_BEARER_TOKEN_BEDROCK";
  return undefined;
}

// An AWS region name such as us-east-1, us-gov-west-1 or eusc-de-east-1, or one of the
// AWS SDK's FIPS forms of it, fips-us-east-1 or us-east-1-fips, for that region's FIPS
// endpoint. Any other value would fail in the AWS SDK or at AWS, with a less clear error.
const AWS_REGION_NAME = /^(?:fips-)?[a-z0-9]+(?:-[a-z0-9]+)*-\d+(?:-fips)?$/;

/** An amazon-bedrock row's saved region, trimmed; undefined when none is saved. */
function bedrockRowRegion(providerConfig: ProviderModelConfig): string | undefined {
  const region = providerConfig.config?.awsRegion;
  if (region === undefined) return undefined;
  // Ignoring a saved value would run the call in this service's region instead.
  if (typeof region !== "string" || !AWS_REGION_NAME.test(region.trim())) {
    throw new ProviderConfigError(
      "AWS Bedrock provider has an invalid region; set it again in workspace settings",
    );
  }
  return region.trim();
}

// pi-ai's Bedrock transport runs a call in the region of a model ID that is a Bedrock
// ARN (it matches /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/), ahead of AWS_REGION.
// This pattern matches every ID that one does and captures the same region.
const BEDROCK_ARN_REGION = /^arn:[^:]+:bedrock:([^:]+):/;

/**
 * Refuse an amazon-bedrock row's model ARN in another region than the row's saved one,
 * which would run the call there with the row's credentials, and any model ARN on a row
 * saved with a FIPS region, which would run at the regular endpoint of the ARN's region.
 * With no saved region there is nothing to conflict with, and the ARN's region is used.
 */
function assertBedrockModelInRowRegion(modelId: string, providerConfig: ProviderModelConfig): void {
  const rowRegion = bedrockRowRegion(providerConfig);
  const arnRegion = BEDROCK_ARN_REGION.exec(modelId)?.[1];
  if (!rowRegion || !arnRegion) return;
  // The two forms the AWS SDK reads as FIPS (@smithy/config-resolver's isFipsRegion).
  if (rowRegion.startsWith("fips-") || rowRegion.endsWith("-fips")) {
    throw new ProviderConfigError(
      `AWS Bedrock model ARNs run at their own region's regular endpoint, outside the FIPS ` +
        `endpoint of this provider's region ${rowRegion}; use a model ID that is not an ARN, ` +
        `or save the region as ${rowRegion.replace(/^fips-|-fips$/g, "")} without FIPS`,
    );
  }
  if (arnRegion !== rowRegion) {
    throw new ProviderConfigError(
      `AWS Bedrock model ARN is in region ${arnRegion}, not this provider's region ${rowRegion}; ` +
        `use a model in ${rowRegion} or a provider saved for ${arnRegion}`,
    );
  }
}

function storedBedrockKeys(key: string): { accessKeyId: string; secretAccessKey: string } {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(key);
  } catch {
    // Reported below with the other unusable shapes.
  }
  const { awsAccessKeyId, awsSecretAccessKey } = (parsed ?? {}) as Record<string, unknown>;
  if (
    typeof awsAccessKeyId !== "string" ||
    !awsAccessKeyId ||
    typeof awsSecretAccessKey !== "string" ||
    !awsSecretAccessKey
  ) {
    throw new ProviderConfigError(
      "AWS Bedrock provider has no usable access keys; re-enter them in workspace settings",
    );
  }
  return { accessKeyId: awsAccessKeyId, secretAccessKey: awsSecretAccessKey };
}

/**
 * The credential and region options of a pi-ai call on an amazon-bedrock BYOK
 * row, spread over the call's own options. Undefined for any other adapter.
 *
 * pi-ai's Bedrock transport never reads `apiKey`: it signs with the
 * AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in `options.env`, else with this
 * process's AWS credential chain, and takes the region from AWS_REGION there,
 * else from the process (a model ARN's own region comes first, which
 * resolvePiModel checks). So a row's stored keys and region go in `env`, and a
 * default-credentials row passes only its region. `apiKey` is cleared so the
 * stored key JSON never reaches the transport.
 */
export function bedrockCallOptions(
  providerConfig: ProviderModelConfig | null,
): { apiKey: undefined; env: Record<string, string> } | undefined {
  if (providerConfig?.adapter !== LLMAdapter.AMAZON_BEDROCK) return undefined;
  const env: Record<string, string> = {};
  const region = bedrockRowRegion(providerConfig);
  if (region) env.AWS_REGION = region;
  if (providerConfig.key !== BEDROCK_USE_DEFAULT_CREDENTIALS) {
    const { accessKeyId, secretAccessKey } = storedBedrockKeys(providerConfig.key);
    const ambient = ambientAwsToken();
    if (ambient) {
      throw new ProviderConfigError(
        `AWS Bedrock access keys cannot be used while this service sets ${ambient}`,
      );
    }
    env.AWS_ACCESS_KEY_ID = accessKeyId;
    env.AWS_SECRET_ACCESS_KEY = secretAccessKey;
  }
  return { apiKey: undefined, env };
}

/** The user-facing error for a BYOK provider that fetchProviderConfig cannot resolve. */
export function byokProviderMissingMessage(providerName: string): string {
  return `BYOK provider "${providerName}" not found or disabled in workspace settings`;
}

const configCache = new Map<string, { config: ProviderModelConfig; expiresAt: number }>();
const CONFIG_CACHE_TTL_MS = 60_000;

/**
 * Resolve full BYOK provider config (decrypted key + adapter + baseUrl + config).
 * Cached for 60s. Unsafe URLs throw; missing, disabled or blank-key rows and DB errors return null.
 */
export async function fetchProviderConfig(
  workspaceId: string,
  providerName: string,
): Promise<ProviderModelConfig | null> {
  const cacheKey = `${workspaceId}:${providerName}`;
  const cached = configCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.config.baseUrl) assertPublicProviderUrl(cached.config.baseUrl);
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
      if (row.baseUrl) assertPublicProviderUrl(row.baseUrl);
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
    if (err instanceof InvalidProviderUrlError) throw err;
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
        try {
          const cfg = await fetchProviderConfig(workspaceId, row.provider);
          if (cfg) return cfg.key;
        } catch (err) {
          if (!(err instanceof InvalidProviderUrlError)) throw err;
        }
      }
    }
  } catch (err) {
    console.warn(`[model-resolver] BYOK key scan failed for piProvider="${piProvider}":`, err);
  }
  return null;
}
