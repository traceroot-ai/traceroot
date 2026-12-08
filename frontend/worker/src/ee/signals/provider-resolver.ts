import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
import {
  ADAPTER_MODELS,
  DIGEST_SUMMARY_SYSTEM_MODEL_ID,
  LLMAdapter,
  PROVIDER_PRIORITY,
  SYSTEM_MODELS,
  decisionModelAlias,
  defaultAdapterModel,
  isDecisionAdapter,
} from "@traceroot/core/llm-providers";
import {
  fetchProviderConfig,
  findByokKeyForPiProvider,
  isSystemModelId,
  resolvePiModel,
} from "@traceroot/core/model-resolver";
import {
  ASSIGN_CHAT_MODEL_ID,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  EMBEDDING_MODEL,
  GEMINI_EMBEDDING_MODEL,
} from "./config.js";
import type { SignalEmbeddingTarget } from "./embedding.js";
import type { SignalChatTarget } from "./models.js";

export interface SignalChatLookupDb {
  modelProvider?: {
    findMany(args: {
      where: { workspaceId: string; enabled: boolean };
      select: { provider: true; adapter: true; config: true; customModels: true };
    }): Promise<
      Array<{ provider: string; adapter: string; config: unknown; customModels: string[] }>
    >;
  };
  detector?: {
    findFirst(args: {
      where: {
        projectId: string;
        detectionProvider: string;
        detectionModel: { not: null };
      };
      select: { detectionModel: true };
    }): Promise<{ detectionModel: string | null } | null>;
  };
}

export interface SignalChatLookupInput {
  db?: SignalChatLookupDb;
  workspaceId: string;
  projectId: string;
  detector?: {
    detectionModel?: string | null;
    detectionProvider?: string | null;
    detectionSource?: string | null;
  };
  project?: {
    rcaModel?: string | null;
    rcaProvider?: string | null;
    rcaSource?: string | null;
  };
}

const SYSTEM_ASSIGN_MODELS: Partial<Record<string, string>> = {
  openai: ASSIGN_CHAT_MODEL_ID,
  anthropic: DIGEST_SUMMARY_SYSTEM_MODEL_ID,
  google: "gemini-2.5-flash",
};

function firstConfiguredModel(
  config: unknown,
  customModels: readonly string[] = [],
): string | null {
  const obj = config && typeof config === "object" ? (config as Record<string, unknown>) : {};
  if (typeof obj.defaultModel === "string" && obj.defaultModel.trim()) {
    return obj.defaultModel.trim();
  }
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (typeof item === "string" && item.trim()) return item.trim();
    }
  }
  for (const item of customModels) if (item.trim()) return item.trim();
  return null;
}

function adapterFallbackModel(adapter: string): string | null {
  const catalog = ADAPTER_MODELS[adapter as LLMAdapter];
  if (!catalog || catalog.length === 0) return null;
  return (
    defaultAdapterModel(
      adapter as LLMAdapter,
      catalog.map((m) => m.id),
    ) ?? null
  );
}

async function resolveByokTarget(
  workspaceId: string,
  providerName: string | null | undefined,
  modelId: string | null | undefined,
): Promise<SignalChatTarget | null> {
  if (!providerName || !modelId) return null;
  if (decisionModelAlias(modelId)) return null;
  const cfg = await fetchProviderConfig(workspaceId, providerName);
  if (!cfg || isDecisionAdapter(cfg.adapter)) return null;
  return {
    model: resolvePiModel(modelId, cfg),
    apiKey: cfg.key,
    isByok: true,
  };
}

/**
 * Resolve which chat LLM handles signal assignment/writing/validation for a
 * workspace + detector. Independent of OpenAI: honours env overrides, the
 * detector's or project's BYOK provider (e.g. Groq, OpenRouter, Anthropic),
 * any enabled workspace BYOK provider, and any configured system provider.
 */
export async function resolveSignalChatTarget(
  input: SignalChatLookupInput,
): Promise<SignalChatTarget | null> {
  const { db, workspaceId, projectId, detector, project } = input;

  // 1. Explicit deployment override (optional env vars)
  const envModel = process.env.SIGNALS_CHAT_MODEL?.trim();
  const envProvider = process.env.SIGNALS_CHAT_PROVIDER?.trim();
  const envKey = process.env.SIGNALS_CHAT_API_KEY?.trim();
  const envBaseUrl = process.env.SIGNALS_CHAT_BASE_URL?.trim() || null;
  if (envModel && envKey) {
    const adapter = envProvider || LLMAdapter.OPENAI;
    const model = resolvePiModel(envModel, {
      adapter,
      key: envKey,
      baseUrl: envBaseUrl,
      config: null,
    });
    return { model, apiKey: envKey, isByok: false };
  }
  if (envModel && envProvider) {
    try {
      const byok = await resolveByokTarget(workspaceId, envProvider, envModel);
      if (byok) return byok;
    } catch (error) {
      console.warn(
        "[Signals] explicit workspace chat provider lookup failed; trying fallbacks",
        error,
      );
    }
  }

  // 2. Detector's own BYOK provider (e.g. Groq / OpenRouter / Anthropic / Gemini)
  if (detector?.detectionSource === "byok") {
    const target = await resolveByokTarget(
      workspaceId,
      detector.detectionProvider,
      detector.detectionModel,
    );
    if (target) return target;
  }

  // 3. Project's RCA BYOK provider
  if (project?.rcaSource === "byok") {
    const target = await resolveByokTarget(workspaceId, project.rcaProvider, project.rcaModel);
    if (target) return target;
  }

  // 4. Explicit system model configured on the detector
  if (
    detector?.detectionModel &&
    isSystemModelId(detector.detectionModel) &&
    !decisionModelAlias(detector.detectionModel)
  ) {
    const model = resolvePiModel(detector.detectionModel, null);
    const sysKey = getEnvApiKey(model.provider);
    if (sysKey) return { model, apiKey: sysKey, isByok: false };
    const nativeByokKey = await findByokKeyForPiProvider(workspaceId, model.provider, {
      nativeOnly: true,
    });
    if (nativeByokKey) return { model, apiKey: nativeByokKey, isByok: true };
  }

  // 5. Any enabled workspace BYOK provider with a resolvable model ID
  if (db?.modelProvider) {
    // A transient workspace-provider lookup must not prevent system env keys
    // later in the resolver from serving this job.
    let rows: Awaited<ReturnType<NonNullable<SignalChatLookupDb["modelProvider"]>["findMany"]>> =
      [];
    try {
      rows = await db.modelProvider.findMany({
        where: { workspaceId, enabled: true },
        select: { provider: true, adapter: true, config: true, customModels: true },
      });
    } catch (error) {
      console.warn(
        "[Signals] workspace chat provider lookup failed; trying system providers",
        error,
      );
    }
    for (const row of rows) {
      try {
        if (isDecisionAdapter(row.adapter)) continue;
        const modelId =
          firstConfiguredModel(row.config, row.customModels) ??
          adapterFallbackModel(row.adapter) ??
          (db.detector
            ? ((
                await db.detector.findFirst({
                  where: {
                    projectId,
                    detectionProvider: row.provider,
                    detectionModel: { not: null },
                  },
                  select: { detectionModel: true },
                })
              )?.detectionModel ?? null)
            : null);
        const target = await resolveByokTarget(workspaceId, row.provider, modelId);
        if (target) return target;
      } catch (error) {
        console.warn(
          `[Signals] provider ${row.provider} could not be resolved; trying fallbacks`,
          error,
        );
      }
    }
  }

  // 6. System provider priority fallback (OpenAI, Anthropic, Google, DeepSeek, etc.)
  for (const adapter of PROVIDER_PRIORITY) {
    const sys = SYSTEM_MODELS.find((s) => s.piAIProvider === adapter);
    if (!sys || sys.models.length === 0) continue;
    const preferredId = SYSTEM_ASSIGN_MODELS[sys.piAIProvider];
    // Never silently change the model chosen for assignment. A configured
    // provider with no supported assignment model is skipped.
    if (preferredId && !sys.models.some((m) => m.id === preferredId)) continue;
    const modelId = preferredId ?? sys.models[0].id;
    const envVarKey = process.env[sys.envVar]?.trim() || getEnvApiKey(sys.piAIProvider);
    if (envVarKey) {
      return { model: resolvePiModel(modelId, null), apiKey: envVarKey, isByok: false };
    }
    const nativeKey = await findByokKeyForPiProvider(workspaceId, sys.piAIProvider, {
      nativeOnly: true,
    });
    if (nativeKey) {
      return { model: resolvePiModel(modelId, null), apiKey: nativeKey, isByok: true };
    }
  }

  return null;
}

/**
 * Resolve which embedding source produces shortlist vectors for a workspace.
 * Falls back to the backend's local Sentence Transformer whenever no dedicated
 * embedding provider (OpenAI / Gemini / explicit OpenAI-compatible URL) exists.
 */
export async function resolveSignalEmbeddingTarget(
  db: Pick<SignalChatLookupDb, "modelProvider"> | undefined,
  workspaceId: string,
): Promise<SignalEmbeddingTarget> {
  // 1. Explicit OpenAI-compatible embedding endpoint override (e.g. Ollama / TEI / vLLM / LiteLLM)
  const explicitBase = process.env.SIGNALS_EMBEDDING_BASE_URL?.trim();
  const explicitModel = process.env.SIGNALS_EMBEDDING_MODEL?.trim();
  const explicitKey = process.env.SIGNALS_EMBEDDING_API_KEY?.trim() ?? "";
  if (explicitBase) {
    return {
      kind: "openai",
      apiKey: explicitKey,
      baseUrl: explicitBase,
      model: explicitModel || EMBEDDING_MODEL,
      provider: process.env.SIGNALS_EMBEDDING_PROVIDER?.trim() || "custom",
      isByok: false,
    };
  }

  // 2. OpenAI system key
  const openaiEnvKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiEnvKey) {
    return {
      kind: "openai",
      apiKey: openaiEnvKey,
      model: explicitModel || EMBEDDING_MODEL,
      provider: "openai",
      isByok: false,
    };
  }

  // 3. Google Gemini system key
  const geminiEnvKey =
    process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (geminiEnvKey) {
    return {
      kind: "gemini",
      apiKey: geminiEnvKey,
      model: explicitModel || GEMINI_EMBEDDING_MODEL,
      provider: "google",
      isByok: false,
    };
  }

  // 4. Native workspace OpenAI / Google BYOK rows (chat-only proxies like Groq are skipped -> local)
  if (db?.modelProvider) {
    let rows: Awaited<ReturnType<NonNullable<SignalChatLookupDb["modelProvider"]>["findMany"]>> =
      [];
    try {
      rows = await db.modelProvider.findMany({
        where: { workspaceId, enabled: true },
        select: { provider: true, adapter: true, config: true, customModels: true },
      });
    } catch (error) {
      // Workspace embeddings are optional; a database outage falls back to the
      // local embedder rather than preventing signal assignment.
      console.warn(
        "[Signals] workspace embedding provider lookup failed; using local embeddings",
        error,
      );
    }
    for (const row of rows) {
      try {
        if (row.adapter === LLMAdapter.OPENAI) {
          const cfg = await fetchProviderConfig(workspaceId, row.provider);
          if (cfg) {
            return {
              kind: "openai",
              apiKey: cfg.key,
              baseUrl: cfg.baseUrl ?? undefined,
              model: explicitModel || EMBEDDING_MODEL,
              provider: row.provider,
              isByok: true,
            };
          }
        }
        if (row.adapter === LLMAdapter.GOOGLE) {
          const cfg = await fetchProviderConfig(workspaceId, row.provider);
          if (cfg) {
            return {
              kind: "gemini",
              apiKey: cfg.key,
              baseUrl: cfg.baseUrl ?? undefined,
              model: explicitModel || GEMINI_EMBEDDING_MODEL,
              provider: row.provider,
              isByok: true,
            };
          }
        }
      } catch (error) {
        console.warn(
          `[Signals] embedding provider ${row.provider} could not be resolved; using local embeddings`,
          error,
        );
      }
    }
  }

  // 5. Local Sentence Transformer via backend /api/v1/internal/signals/embeddings
  return {
    kind: "local",
    model: process.env.SIGNALS_LOCAL_EMBEDDING_MODEL?.trim() || DEFAULT_LOCAL_EMBEDDING_MODEL,
  };
}
