// Model source — system (traceroot-hosted) or BYOK (user's own keys)
export const ModelSource = {
  SYSTEM: "system",
  BYOK: "byok",
} as const;
export type ModelSource = (typeof ModelSource)[keyof typeof ModelSource];

// Adapter enum — maps to pi-ai provider names
export const LLMAdapter = {
  OPENAI: "openai",
  ANTHROPIC: "anthropic",
  AZURE: "azure",
  GOOGLE: "google",
  AMAZON_BEDROCK: "amazon-bedrock",
  DEEPSEEK: "deepseek",
  OPENROUTER: "openrouter",
  XAI: "xai",
  MOONSHOT: "moonshot",
  ZAI: "zai",
  TYPESAFE: "typesafe",
  MISTRAL: "mistral",
} as const;
export type LLMAdapter = (typeof LLMAdapter)[keyof typeof LLMAdapter];

// Maps our adapter name → pi-ai's getModel() provider argument
export const ADAPTER_TO_PI_AI: Record<string, string> = {
  openai: "openai",
  anthropic: "anthropic",
  azure: "azure-openai-responses",
  google: "google",
  "amazon-bedrock": "amazon-bedrock",
  deepseek: "openai", // OpenAI-compatible
  openrouter: "openrouter",
  xai: "openai", // OpenAI-compatible
  moonshot: "openai", // OpenAI-compatible
  zai: "openai", // OpenAI-compatible
  mistral: "mistral",
};

// Default base URLs for adapters
export const ADAPTER_DEFAULT_BASE_URL: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com/v1alpha",
  deepseek: "https://api.deepseek.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  xai: "https://api.x.ai/v1",
  moonshot: "https://api.moonshot.ai/v1",
  zai: "https://open.bigmodel.cn/api/paas/v4",
  typesafe: "https://api.typesafe.ai/v1",
  mistral: "https://api.mistral.ai",
};

// API protocol per adapter — used to build fallback model objects for BYOK models
// not found in pi-ai's registry. Must match pi-ai's registered API providers.
// OpenAI proper defaults to the Responses API: newer model families reject
// function tools on chat completions unless reasoning is explicitly disabled.
// Chat completions stays selectable per model (modelProtocols) for
// OpenAI-compatible proxies that only implement that endpoint.
export const ADAPTER_API_PROTOCOL: Record<string, string> = {
  openai: "openai-responses",
  anthropic: "anthropic-messages",
  azure: "azure-openai-responses",
  google: "google-generative-ai",
  "amazon-bedrock": "bedrock-converse-stream",
  deepseek: "openai-completions",
  openrouter: "openai-completions",
  xai: "openai-completions",
  moonshot: "openai-completions",
  zai: "openai-completions",
  mistral: "mistral-conversations",
};

export interface LLMModelDef {
  id: string;
  /** Display label — intentionally set equal to id so the UI shows the exact model ID sent to the API */
  label: string;
  /** Cost per 1M input tokens in USD */
  inputCostPer1M?: number;
  /** Cost per 1M output tokens in USD */
  outputCostPer1M?: number;
  /** Override the provider-level apiProtocol for this specific model */
  apiProtocol?: string;
  /**
   * Makes the entry a detector-only decision model: the API model it calls on
   * the adapter's decision endpoint, and the identity it is priced and traced
   * under. Read into DECISION_MODEL_ALIASES.
   */
  decisionModel?: string;
}

// ──────────────────────────────────────────────
// System models — always available via env vars.
// ──────────────────────────────────────────────
/**
 * Detector-specific hosted screening model.
 *
 * This is intentionally not `resolvePiModel(undefined, null)`: detector evals
 * use a stable cheap-and-fast model instead of the general provider-priority
 * fallback used by other model resolution paths.
 *
 * gpt-6-luna was chosen in #2485: on a labeled synthetic judge comparison it matched
 * the frontier models' verdicts at ~1/13 of claude-haiku-4-5's cost and half
 * its latency, where claude-haiku-4-5 raised false positives on long traces.
 */
export const DETECTOR_SYSTEM_DEFAULT_MODEL_ID = "gpt-6-luna";

/**
 * What an unpinned detector screens on when no OpenAI key resolves (neither
 * OPENAI_API_KEY nor a workspace OpenAI key), so Anthropic-only deployments
 * keep screening instead of failing every run.
 */
export const DETECTOR_SYSTEM_FALLBACK_MODEL_ID = "claude-haiku-5-5";

/**
 * Hosted model for the finding-digest summary paragraph. Kept apart from the
 * detector default: that digest is the path deployments without OPENAI_API_KEY
 * use (with a key, signals send their own digest), so it stays on Anthropic.
 */
export const DIGEST_SUMMARY_SYSTEM_MODEL_ID = "claude-haiku-4-5";

export const SYSTEM_MODELS: {
  provider: string;
  envVar: string;
  piAIProvider: string;
  /** pi-ai API protocol used to construct fallback model objects */
  apiProtocol: string;
  models: (LLMModelDef & { requiresExplicitSource?: boolean })[];
}[] = [
  {
    provider: "Anthropic",
    envVar: "ANTHROPIC_API_KEY",
    piAIProvider: "anthropic",
    apiProtocol: "anthropic-messages",
    // claude-fable-5 and its successors (5-1, 5-2) are deliberately excluded from
    // SYSTEM_MODELS: they require 30-day data retention (not available under
    // zero-data-retention configurations). They are available exclusively via BYOK
    // (ADAPTER_MODELS.anthropic).
    models: [
      { id: "claude-opus-5-5", label: "claude-opus-5-5", requiresExplicitSource: true },
      { id: "claude-opus-4-8", label: "claude-opus-4-8" },
      { id: "claude-opus-4-7", label: "claude-opus-4-7" },
      { id: "claude-opus-4-6", label: "claude-opus-4-6" },
      { id: "claude-sonnet-5", label: "claude-sonnet-5" },
      { id: "claude-sonnet-5-5", label: "claude-sonnet-5-5", requiresExplicitSource: true },
      { id: "claude-sonnet-4-6", label: "claude-sonnet-4-6" },
      { id: "claude-opus-4-5", label: "claude-opus-4-5" },
      { id: "claude-sonnet-4-5", label: "claude-sonnet-4-5" },
      { id: "claude-haiku-5-5", label: "claude-haiku-5-5" },
      { id: "claude-haiku-4-5", label: "claude-haiku-4-5" },
    ],
  },
  {
    provider: "OpenAI",
    envVar: "OPENAI_API_KEY",
    piAIProvider: "openai",
    apiProtocol: "openai-responses",
    models: [
      { id: "gpt-5.5", label: "gpt-5.5" },
      { id: "gpt-6-luna", label: "gpt-6-luna" },
      { id: "gpt-5.4", label: "gpt-5.4" },
      { id: "gpt-5.4-mini", label: "gpt-5.4-mini" },
      { id: "gpt-5.4-nano", label: "gpt-5.4-nano" },
      { id: "gpt-5", label: "gpt-5" },
      { id: "gpt-5-mini", label: "gpt-5-mini" },
      // The o-series rejects reasoning effort "none", which the Responses client
      // sends when no effort is requested; chat completions sends nothing for them.
      { id: "o3", label: "o3", apiProtocol: "openai-completions" },
      { id: "gpt-5.3-codex", label: "gpt-5.3-codex" },
      { id: "gpt-5.6-sol", label: "gpt-5.6-sol", requiresExplicitSource: true },
      { id: "gpt-5.6-terra", label: "gpt-5.6-terra", requiresExplicitSource: true },
      { id: "gpt-6-sol", label: "gpt-6-sol", requiresExplicitSource: true },
    ],
  },
];

/** Models previously available only via BYOK need an explicit hosted RCA selection. */
export function requiresExplicitHostedSource(modelId: string | null | undefined): boolean {
  return SYSTEM_MODELS.some(({ models }) =>
    models.some((m) => m.id === modelId && m.requiresExplicitSource),
  );
}

// Provider priority for default model selection (highest first).
// Used by both the frontend ModelSelector (matches all providers including BYOK)
// and the backend getDefaultSystemModel() (only matches SYSTEM_MODELS entries;
// entries without a matching system provider are silently skipped server-side).
export const PROVIDER_PRIORITY: LLMAdapter[] = [
  LLMAdapter.ANTHROPIC,
  LLMAdapter.OPENAI,
  LLMAdapter.DEEPSEEK,
  LLMAdapter.XAI,
  LLMAdapter.MOONSHOT,
  LLMAdapter.ZAI,
  LLMAdapter.GOOGLE,
  LLMAdapter.MISTRAL,
  LLMAdapter.OPENROUTER,
  LLMAdapter.AZURE,
  LLMAdapter.AMAZON_BEDROCK,
];

// Curated model catalog per adapter — used for dropdown selection in BYOK provider settings.
// Adapters NOT listed here (azure, amazon-bedrock, openrouter) use free-text input.
export const ADAPTER_MODELS: Partial<Record<LLMAdapter, LLMModelDef[]>> = {
  openai: [
    { id: "gpt-6.3-astra", label: "gpt-6.3-astra" },
    { id: "gpt-6.2-sol", label: "gpt-6.2-sol" },
    { id: "gpt-6.2-sol-healthcare", label: "gpt-6.2-sol-healthcare" },
    { id: "gpt-6.2-astra", label: "gpt-6.2-astra" },
    { id: "gpt-6.2-astra-law", label: "gpt-6.2-astra-law" },
    { id: "gpt-6.3-astra-law", label: "gpt-6.3-astra-law" },
    { id: "gpt-6.2-astra-healthcare", label: "gpt-6.2-astra-healthcare" },
    { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
    { id: "gpt-6.1-sol-healthcare", label: "gpt-6.1-sol-healthcare" },
    { id: "gpt-6.1-terra", label: "gpt-6.1-terra" },
    { id: "gpt-6-astra", label: "gpt-6-astra" },
    { id: "gpt-6-astra-law", label: "gpt-6-astra-law" },
    { id: "gpt-6-astra-healthcare", label: "gpt-6-astra-healthcare" },
    { id: "gpt-6-sol", label: "gpt-6-sol" },
    { id: "gpt-6-luna", label: "gpt-6-luna" },
    // Detector-only: gpt-6-luna on the Decisions API.
    { id: "gpt-6-luna-decisions", label: "gpt-6-luna-decisions", decisionModel: "gpt-6-luna" },
    { id: "gpt-5.6-sol", label: "gpt-5.6-sol" },
    { id: "gpt-5.6-terra", label: "gpt-5.6-terra" },
    { id: "gpt-5.6-luna", label: "gpt-5.6-luna" },
    { id: "gpt-5.6-cyber", label: "gpt-5.6-cyber" },
    { id: "gpt-5.5", label: "gpt-5.5" },
    { id: "gpt-5.5-pro", label: "gpt-5.5-pro" },
    { id: "gpt-5.4", label: "gpt-5.4" },
    { id: "gpt-5.4-pro", label: "gpt-5.4-pro" },
    { id: "gpt-5.4-mini", label: "gpt-5.4-mini" },
    { id: "gpt-5.2", label: "gpt-5.2" },
    { id: "gpt-5.2-pro", label: "gpt-5.2-pro" },
    { id: "gpt-5", label: "gpt-5" },
    { id: "gpt-5-search-api", label: "gpt-5-search-api" },
    { id: "gpt-5-mini", label: "gpt-5-mini" },
    // See the o-series note on SYSTEM_MODELS.
    { id: "o3", label: "o3", apiProtocol: "openai-completions" },
  ],
  anthropic: [
    { id: "claude-fable-5-2", label: "claude-fable-5-2" },
    { id: "claude-fable-5-1", label: "claude-fable-5-1" },
    { id: "claude-fable-5", label: "claude-fable-5" },
    { id: "claude-opus-5-5", label: "claude-opus-5-5" },
    { id: "claude-opus-5-6", label: "claude-opus-5-6" },
    { id: "claude-opus-5", label: "claude-opus-5" },
    { id: "claude-opus-4-8", label: "claude-opus-4-8" },
    { id: "claude-opus-4-7", label: "claude-opus-4-7" },
    { id: "claude-opus-4-6", label: "claude-opus-4-6" },
    { id: "claude-opus-4-5", label: "claude-opus-4-5" },
    { id: "claude-sonnet-5-5", label: "claude-sonnet-5-5" },
    { id: "claude-sonnet-5-6", label: "claude-sonnet-5-6" },
    { id: "claude-sonnet-5", label: "claude-sonnet-5" },
    { id: "claude-sonnet-4-6", label: "claude-sonnet-4-6" },
    { id: "claude-haiku-5-5", label: "claude-haiku-5-5" },
    { id: "claude-haiku-4-5", label: "claude-haiku-4-5" },
  ],
  google: [
    { id: "gemini-3.8-flash", label: "gemini-3.8-flash" },
    { id: "gemini-4-argon", label: "gemini-4-argon" },
    { id: "gemini-4-carbon", label: "gemini-4-carbon" },
    { id: "gemini-4-hydrogen", label: "gemini-4-hydrogen" },
    { id: "gemini-4-neon", label: "gemini-4-neon" },
    { id: "gemini-3.6-flash", label: "gemini-3.6-flash" },
    { id: "gemini-3.5-flash", label: "gemini-3.5-flash" },
    { id: "gemini-3.5-flash-lite", label: "gemini-3.5-flash-lite" },
    { id: "gemini-3.1-flash-lite", label: "gemini-3.1-flash-lite" },
    { id: "gemini-3.1-pro-preview", label: "gemini-3.1-pro-preview" },
    { id: "gemini-3-flash-preview", label: "gemini-3-flash-preview" },
    { id: "gemini-robotics-er-2-preview", label: "gemini-robotics-er-2-preview" },
    { id: "gemini-2.5-flash", label: "gemini-2.5-flash" },
    { id: "gemini-2.5-pro", label: "gemini-2.5-pro" },
  ],
  deepseek: [
    { id: "deepseek-v4-pro", label: "deepseek-v4-pro" },
    { id: "deepseek-flash", label: "deepseek-flash" },
    { id: "deepseek-v4-flash", label: "deepseek-v4-flash" },
  ],
  xai: [
    { id: "grok-4.7", label: "grok-4.7" },
    { id: "grok-4.6", label: "grok-4.6" },
    { id: "grok-4.5", label: "grok-4.5" },
    { id: "grok-4.3", label: "grok-4.3" },
    { id: "grok-4.20", label: "grok-4.20" },
    { id: "grok-4.20-0309-non-reasoning", label: "grok-4.20-0309-non-reasoning" },
    { id: "grok-4", label: "grok-4" },
    { id: "grok-build-0.1", label: "grok-build-0.1" },
  ],
  moonshot: [
    { id: "kimi-k3", label: "kimi-k3" },
    { id: "kimi-k2.7-code", label: "kimi-k2.7-code" },
    { id: "kimi-k2.7-code-highspeed", label: "kimi-k2.7-code-highspeed" },
    { id: "kimi-k2.6", label: "kimi-k2.6" },
    { id: "kimi-k2.5", label: "kimi-k2.5" },
    { id: "kimi-k2-thinking", label: "kimi-k2-thinking" },
  ],
  zai: [
    { id: "glm-5.2", label: "glm-5.2" },
    { id: "glm-5.3", label: "glm-5.3" },
    { id: "glm-5.3-flash", label: "glm-5.3-flash" },
    { id: "glm-5.3-flashx", label: "glm-5.3-flashx" },
    { id: "glm-5.1", label: "glm-5.1" },
    { id: "glm-5", label: "glm-5" },
    { id: "glm-5-turbo", label: "glm-5-turbo" },
    { id: "glm-4.7", label: "glm-4.7" },
    { id: "glm-4.7-flash", label: "glm-4.7-flash" },
    { id: "glm-4.7-flashx", label: "glm-4.7-flashx" },
    { id: "glm-4.6", label: "glm-4.6" },
    { id: "glm-4.5", label: "glm-4.5" },
    { id: "glm-4.5-x", label: "glm-4.5-x" },
    { id: "glm-4.5v", label: "glm-4.5v" },
    { id: "glm-4.5-air", label: "glm-4.5-air" },
    { id: "glm-4.5-airx", label: "glm-4.5-airx" },
    { id: "glm-4.5-flash", label: "glm-4.5-flash" },
    { id: "glm-4-32b-0414-128k", label: "glm-4-32b-0414-128k" },
  ],
  typesafe: [
    { id: "jev-1.13.0", label: "jev-1.13.0" },
    { id: "jev-1.14.0", label: "jev-1.14.0" },
  ],
  mistral: [
    { id: "mistral-large-latest", label: "mistral-large-latest" },
    { id: "mistral-small-latest", label: "mistral-small-latest" },
    { id: "ministral-8b-latest", label: "ministral-8b-latest" },
    { id: "ministral-3b-latest", label: "ministral-3b-latest" },
  ],
};

// Only where the default is not the first listed model.
const ADAPTER_DEFAULT_MODELS: Partial<Record<LLMAdapter, string>> = {
  // Fable leads the list as the most capable, but costs more and needs 30-day retention.
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.2-sol",
};

/** The model a new BYOK key and "Add Model" start with, picked from `modelIds`. */
export function defaultAdapterModel(
  adapter: LLMAdapter,
  modelIds: readonly string[],
): string | undefined {
  const preferred = ADAPTER_DEFAULT_MODELS[adapter];
  return preferred && modelIds.includes(preferred) ? preferred : modelIds[0];
}

/**
 * The protocol a model runs on under an adapter when the workspace has not
 * overridden it: the catalog entry's own `apiProtocol` when it sets one, else
 * the adapter default. Shared by the resolver and the provider dialog so what
 * the dialog shows as the default is what the resolver will use.
 */
export function defaultApiProtocol(adapter: string, modelId?: string): string {
  const catalog = ADAPTER_MODELS[adapter as LLMAdapter];
  const perModel = modelId ? catalog?.find((m) => m.id === modelId)?.apiProtocol : undefined;
  return perModel ?? ADAPTER_API_PROTOCOL[adapter] ?? "";
}

// Available API protocols per adapter — shown in provider settings UI
// When multiple protocols are available, user can choose; otherwise the default is used.
export const ADAPTER_AVAILABLE_PROTOCOLS: Record<string, { value: string; label: string }[]> = {
  openai: [
    { value: "openai-responses", label: "Responses API" },
    { value: "openai-completions", label: "Chat Completions" },
  ],
  anthropic: [{ value: "anthropic-messages", label: "Messages API" }],
  azure: [{ value: "azure-openai-responses", label: "Azure OpenAI Responses" }],
  google: [{ value: "google-generative-ai", label: "Generative AI" }],
  "amazon-bedrock": [{ value: "bedrock-converse-stream", label: "Bedrock Converse" }],
  deepseek: [{ value: "openai-completions", label: "Chat Completions" }],
  openrouter: [
    { value: "openai-completions", label: "Chat Completions" },
    { value: "openai-responses", label: "Responses API" },
  ],
  xai: [{ value: "openai-completions", label: "Chat Completions" }],
  moonshot: [{ value: "openai-completions", label: "Chat Completions" }],
  zai: [{ value: "openai-completions", label: "Chat Completions" }],
  mistral: [{ value: "mistral-conversations", label: "Mistral Conversations" }],
};

// Adapter UI metadata
export const ADAPTER_CONFIG: Record<
  string,
  {
    label: string;
    requiresBaseUrl: boolean;
    credentialType: "api-key" | "aws";
  }
> = {
  openai: {
    label: "OpenAI",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  anthropic: {
    label: "Anthropic",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  azure: {
    label: "Azure OpenAI",
    requiresBaseUrl: true,
    credentialType: "api-key",
  },
  google: {
    label: "Google Gemini",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  "amazon-bedrock": {
    label: "AWS Bedrock",
    requiresBaseUrl: false,
    credentialType: "aws",
  },
  deepseek: {
    label: "DeepSeek",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  openrouter: {
    label: "OpenRouter",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  xai: {
    label: "xAI",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  moonshot: {
    label: "Moonshot (Kimi)",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  zai: {
    label: "Z.AI (GLM)",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  mistral: {
    label: "Mistral",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
  typesafe: {
    label: "TypeSafe AI",
    requiresBaseUrl: false,
    credentialType: "api-key",
  },
};

// Decision adapters return typed answers with probabilities, not chat text, so
// they are kept out of the pi-ai maps and only run as a detector backend.
export function isDecisionAdapter(adapter: string | null | undefined): boolean {
  return adapter === LLMAdapter.TYPESAFE;
}

/**
 * Detector-only catalog ids for decision models served by a chat adapter,
 * read from the catalog entries that set `decisionModel`, so the two can't
 * drift. The id is what a detector stores and the picker shows; `model` is the
 * API model it calls, and the identity it is priced and traced under.
 * gpt-6-luna itself stays a chat model (and the default chat judge), so the
 * Decisions API needs an id of its own.
 */
export const DECISION_MODEL_ALIASES: Readonly<
  Record<string, { adapter: LLMAdapter; model: string }>
> = Object.fromEntries(
  Object.entries(ADAPTER_MODELS).flatMap(([adapter, models]) =>
    (models ?? []).flatMap((m) =>
      m.decisionModel
        ? [[m.id, { adapter: adapter as LLMAdapter, model: m.decisionModel }] as const]
        : [],
    ),
  ),
);

/** The alias entry for a detector-only decision model id, or null. */
export function decisionModelAlias(
  modelId: string | null | undefined,
): { adapter: LLMAdapter; model: string } | null {
  if (!modelId || !Object.hasOwn(DECISION_MODEL_ALIASES, modelId)) return null;
  return DECISION_MODEL_ALIASES[modelId];
}

const decisionModelIds = new Set<string>([
  ...Object.entries(ADAPTER_MODELS)
    .filter(([adapter]) => isDecisionAdapter(adapter))
    .flatMap(([, models]) => models.map((m) => m.id)),
  ...Object.keys(DECISION_MODEL_ALIASES),
]);

export function isDecisionModelId(modelId: string): boolean {
  return decisionModelIds.has(modelId);
}

export const BEDROCK_USE_DEFAULT_CREDENTIALS = "__BEDROCK_DEFAULT_CREDENTIALS__";

export const BEDROCK_TEMP_CREDENTIALS_ERROR =
  "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.";

export const BEDROCK_REGION_REQUIRED_ERROR = "AWS region is required for AWS Bedrock providers.";

export const BEDROCK_REGION_INVALID_ERROR =
  "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).";

const AWS_REGION_BASE_PATTERN =
  "(?:us|eu|ap|ca|sa|me|af|il|mx|cn|eusc)-(?:gov-|iso[a-z]?-|de-)?(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-[1-9]\\d*";
const AWS_REGION_RE = new RegExp(
  `^(?:fips-${AWS_REGION_BASE_PATTERN}|${AWS_REGION_BASE_PATTERN}(?:-fips)?)$`,
);

export function isValidAwsRegion(region: string | null | undefined): boolean {
  if (typeof region !== "string") return false;
  return AWS_REGION_RE.test(region.trim());
}

export function isTemporaryAwsAccessKeyId(accessKeyId: string | null | undefined): boolean {
  return typeof accessKeyId === "string" && accessKeyId.trim().toUpperCase().startsWith("ASIA");
}

export function parseBedrockStoredAccessKeyId(key: string): string | null {
  if (!key || key === BEDROCK_USE_DEFAULT_CREDENTIALS) return null;
  try {
    const parsed = JSON.parse(key) as { awsAccessKeyId?: unknown };
    return typeof parsed.awsAccessKeyId === "string" ? parsed.awsAccessKeyId : null;
  } catch {
    return null;
  }
}
