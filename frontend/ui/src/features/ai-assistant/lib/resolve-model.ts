/**
 * Pure helpers for resolving the unified LLM model list and the default pick.
 * Shared by ModelSelector (interactive picker) and AgentModelLink (read-only label).
 *
 * Behavior:
 * - While the query is still pending (no data and no error yet — covers both the
 *   initial load and a disabled/no-workspace query), fall back to the compiled-in
 *   SYSTEM_MODELS so the UI still renders something usable.
 * - Once the query has settled (success or error) with no usable data, the result
 *   is genuinely empty — callers must not keep showing the fallback list, since
 *   that's what caused a fallback-only model to get auto-picked as a phantom
 *   default even though the workspace has no real models configured.
 * - When the API response is defined, BYOK models come first, then system models.
 *   No deduplication — both consumers depend on this ordering.
 * - RCA can prefer an available hosted model; other defaults walk PROVIDER_PRIORITY.
 * - Decision models (a TypeSafe provider, or a detector-only alias such as
 *   gpt-6-luna-decisions on an OpenAI row) cannot run chat or RCA; anything
 *   outside a detector picker filters the list with `chatModels` first.
 */
import {
  SYSTEM_MODELS,
  PROVIDER_PRIORITY,
  isDecisionAdapter,
  isDecisionModelId,
} from "@traceroot/core";
import type { LLMModelsResponse } from "@/lib/api";

export interface ResolvedModel {
  id: string;
  label: string;
  provider: string;
  adapter: string;
  source: "system" | "byok";
  /** Only meaningful for BYOK; system models are always supported. */
  supported?: boolean;
}

const FALLBACK_MODELS: ResolvedModel[] = SYSTEM_MODELS.flatMap((s) =>
  s.models.map((m) => ({
    id: m.id,
    label: m.label,
    provider: s.provider,
    adapter: s.piAIProvider,
    source: "system" as const,
    supported: true,
  })),
);

export function flattenAvailableModels(
  data: LLMModelsResponse | undefined,
  isPending: boolean,
): ResolvedModel[] {
  if (!data) return isPending ? FALLBACK_MODELS : [];
  const systemList: ResolvedModel[] = data.systemModels.flatMap((g) =>
    g.models.map((m) => ({
      id: m.id,
      label: m.label,
      provider: g.provider,
      adapter: g.adapter,
      source: "system" as const,
      supported: true,
    })),
  );
  const byokList: ResolvedModel[] = data.byokProviders.flatMap((g) =>
    g.models.map((m) => ({
      id: m.id,
      label: m.label,
      provider: g.provider,
      adapter: g.adapter,
      source: "byok" as const,
      supported: m.supported,
    })),
  );
  return [...byokList, ...systemList];
}

/** False for a decision model, which only a detector can run. */
export function isChatModel(model: { id: string; adapter: string }): boolean {
  return !isDecisionAdapter(model.adapter) && !isDecisionModelId(model.id);
}

export function chatModels<M extends { id: string; adapter: string }>(models: M[]): M[] {
  return models.filter(isChatModel);
}

export function pickDefaultModel(
  models: ResolvedModel[],
  preferredSystemModelId?: string,
): ResolvedModel | undefined {
  // Skip BYOK entries marked `supported: false` (model in the BYOK provider's
  // catalog but flagged unsupported by us). Auto-selecting one would put the
  // selector into an unrunnable state on first render.
  const usable = models.filter((m) => m.supported !== false);
  if (usable.length === 0) return undefined;
  const preferred = usable.find((m) => m.source === "system" && m.id === preferredSystemModelId);
  if (preferred) return preferred;
  for (const adapter of PROVIDER_PRIORITY) {
    const match = usable.find((m) => m.adapter === adapter);
    if (match) return match;
  }
  return usable[0];
}
