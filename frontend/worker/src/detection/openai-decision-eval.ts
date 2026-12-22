/**
 * OpenAI Decisions detector backend: judges one trace with the Decisions API
 * instead of a chat LLM, for BYOK detectors pinned to a decision alias such as
 * `gpt-6-luna-decisions`. The alias is only what the detector stores; the API
 * model (`gpt-6-luna`) is what is called, priced and traced. Failures throw;
 * the sandbox-eval dispatch turns them into an error EvalResult.
 */

import { calculateCost } from "@traceroot/core";
import {
  ADAPTER_DEFAULT_BASE_URL,
  LLMAdapter,
  decisionModelAlias,
} from "@traceroot/core/llm-providers";
import type { ProviderModelConfig } from "@traceroot/core/model-resolver";
import type { DetectorConfig, EvalResult } from "./sandbox-eval.js";
import { buildJevState } from "./jev-state.js";
import { decisionFinding } from "./decision-result.js";
import {
  compileDecisionsInput,
  compileDecisionsQuestions,
  fitDecisionsState,
} from "./openai-decisions-compile.js";
import {
  callDecisions,
  decisionsUsageFromError,
  type DecisionsUsage,
} from "./openai-decisions-client.js";
import { boundedJson } from "./traced-complete.js";
import { currentSelfTraceScope } from "./self-trace-emitter.js";
import { tracedDecision } from "./traced-system-one.js";
import type { TraceTranscript } from "./trace-transcript.js";

/** The API model a detector's decision alias calls, or null if it names none. */
export function openAIDecisionModel(detectionModel: string | null | undefined): string | null {
  const alias = decisionModelAlias(detectionModel);
  return alias?.adapter === LLMAdapter.OPENAI ? alias.model : null;
}

/**
 * Cost in USD of one Decisions call. `input_tokens` includes the cache reads
 * and writes, so they are split out and priced at their own rates. Output is
 * not charged, so it is priced at zero whatever count the response reports.
 * Null when the price lookup fails.
 */
export async function decisionsCost(model: string, usage: DecisionsUsage): Promise<number | null> {
  const uncached = usage.inputTokens - usage.cachedTokens - usage.cacheWriteTokens;
  try {
    return await calculateCost(model, uncached, 0, usage.cachedTokens, usage.cacheWriteTokens);
  } catch (err) {
    console.error(`[Detector] Failed to price decisions usage for model ${model}:`, err);
    return null;
  }
}

/** The cost runOpenAIDecisionDetection priced a billed failure at, or null. */
export function decisionsCostFromError(err: unknown): number | null {
  const cost = err instanceof Error ? (err as { cost?: unknown }).cost : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * Span attributes for the billed usage. Tokens are the reported counts; the
 * cost is always the one the detector run records (0 when pricing failed), so
 * ingest never list-prices the span, output included, against the run.
 */
function usageAttributes(usage: DecisionsUsage, cost: number | null): Record<string, number> {
  return {
    "gen_ai.usage.input_tokens": usage.inputTokens,
    "gen_ai.usage.output_tokens": usage.outputTokens,
    "gen_ai.usage.cache_read.input_tokens": usage.cachedTokens,
    "gen_ai.usage.cache_creation.input_tokens": usage.cacheWriteTokens,
    "decision.token_count.input": usage.inputTokens,
    "decision.token_count.output": usage.outputTokens,
    "llm.cost.total": cost ?? 0,
  };
}

export async function runOpenAIDecisionDetection(params: {
  spansJsonl: string;
  detector: DetectorConfig;
  providerConfig: ProviderModelConfig;
  /** Total budget for the Decisions call, retries included. */
  timeoutMs: number;
  /** The trace's transcript, read instead of its spans; null or absent means spans mode. */
  transcript?: TraceTranscript | null;
  /**
   * Returns the same transcript built with redaction, shared by the trace's
   * detectors, for the recorded preview; built here when absent.
   */
  getRedactedTranscript?: () => TraceTranscript | null;
}): Promise<EvalResult> {
  const { spansJsonl, detector, providerConfig, timeoutMs, transcript } = params;
  const model = openAIDecisionModel(detector.detectionModel);
  if (!model) {
    throw new Error(`Model "${detector.detectionModel}" is not an OpenAI decision model`);
  }
  const baseUrl = providerConfig.baseUrl || ADAPTER_DEFAULT_BASE_URL[LLMAdapter.OPENAI];

  const questions = compileDecisionsQuestions({ template: detector.template ?? null });
  const jevState = buildJevState(spansJsonl, { transcript });
  const fitted = fitDecisionsState(jevState.state);
  const input = compileDecisionsInput({ prompt: detector.prompt, state: fitted.state });
  // The recorded preview is its own projection, redacted with the shared
  // capture policy while each span is still parsed: reduction stringifies
  // large payloads, and a credential-shaped key inside a string is just text
  // to the span's own redaction. The request above keeps the full trace, as
  // Jev's does. Redaction can lengthen a value, so a trace right at the budget
  // may not fit twice; the preview is then left out rather than failing the run.
  // Only built when a self-trace will record it: the span is the only reader,
  // and redacting the full trace is not free. In transcript mode the preview
  // reads the redacted transcript (the shared one, or one buildJevState
  // assembles from the spans), so it is the same mode as the request but
  // never the shared, unredacted text.
  let preview: unknown = null;
  if (currentSelfTraceScope()) {
    try {
      const redactedTranscript =
        transcript && params.getRedactedTranscript ? params.getRedactedTranscript() : undefined;
      preview = buildJevState(spansJsonl, { redact: true, transcript, redactedTranscript }).state;
    } catch {
      /* no preview */
    }
  }

  const result = await tracedDecision(
    {
      name: `decisions ${model}`,
      model,
      input: {
        questions,
        state_preview: boundedJson(preview),
        // Both modes record transcript_input (0 for spans), so spans-mode
        // stats carry one key more than before the transcript.
        state_stats: { ...jevState.stats, json_collapsed_containers: fitted.collapsedContainers },
      },
      attributes: {
        "decision.system": "openai",
        "decision.provider": "openai",
        "decision.model_name": model,
      },
    },
    // Priced once, inside the call, so the span and the run record one cost.
    async () => {
      try {
        const decided = await callDecisions({
          apiKey: providerConfig.key,
          baseUrl,
          model,
          input,
          questions,
          deadlineMs: timeoutMs,
        });
        return { ...decided, cost: await decisionsCost(model, decided.usage) };
      } catch (err) {
        const usage = decisionsUsageFromError(err);
        const cost = usage ? await decisionsCost(model, usage) : null;
        throw err instanceof Error && cost !== null ? Object.assign(err, { cost }) : err;
      }
    },
    (done) => ({
      // The span keeps the model we asked for, as pricing and the run do. The
      // response's model is the provider's text, and a proxy at the BYOK base
      // URL could put anything there, the key included.
      model: null,
      attributes: {
        ...usageAttributes(done.usage, done.cost),
        "decision.model_name": model,
      },
      output: done.answers,
    }),
    (err) => {
      const usage = decisionsUsageFromError(err);
      return usage ? usageAttributes(usage, decisionsCostFromError(err)) : null;
    },
  );

  return {
    ...decisionFinding(result.answers.gate.probability, result.answers.label),
    // An unpriced call stays at 0: the generic token-count fallback would
    // charge output and full-rate cache, which Decisions does not bill.
    inferenceCost: result.cost ?? 0,
    skipCostFallback: true,
    inferenceCalls: [],
    inferenceInputTokens: result.usage.inputTokens,
    inferenceOutputTokens: result.usage.outputTokens,
    inferenceSource: "byok",
    inferenceModel: model,
    inferenceProvider: LLMAdapter.OPENAI,
  };
}
