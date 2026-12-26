/**
 * Jev detector backend: judges one trace with TypeSafe's System One instead of
 * a chat LLM, for detectors whose BYOK provider uses a decision adapter. Jev
 * writes no rationale, so the summary carries the category and probabilities.
 * Failures throw; the sandbox-eval dispatch turns them into an error EvalResult.
 */

import {
  ADAPTER_DEFAULT_BASE_URL,
  ADAPTER_MODELS,
  LLMAdapter,
} from "@traceroot/core/llm-providers";
import type { ProviderModelConfig } from "@traceroot/core/model-resolver";
import type { DetectorConfig, EvalResult } from "./sandbox-eval.js";
import { buildJevState } from "./jev-state.js";
import type { TraceTranscript } from "./trace-transcript.js";
import { compileJevQuestions } from "./jev-compile.js";
import { decisionFinding } from "./decision-result.js";
import { callSystemOne } from "./typesafe-client.js";
import { tracedSystemOne } from "./traced-system-one.js";

export const JEV_DEFAULT_MODEL_ID = ADAPTER_MODELS[LLMAdapter.TYPESAFE]![0].id;

export async function runJevDetection(params: {
  spansJsonl: string;
  detector: DetectorConfig;
  providerConfig: ProviderModelConfig;
  /** Total budget for the System One call, retries included. */
  timeoutMs: number;
  /** The trace's transcript, read instead of its spans; null or absent means spans mode. */
  transcript?: TraceTranscript | null;
}): Promise<EvalResult> {
  const { spansJsonl, detector, providerConfig, timeoutMs } = params;
  const model = detector.detectionModel || JEV_DEFAULT_MODEL_ID;
  const baseUrl = providerConfig.baseUrl || ADAPTER_DEFAULT_BASE_URL[LLMAdapter.TYPESAFE];

  const questions = compileJevQuestions({
    prompt: detector.prompt,
    template: detector.template ?? null,
  });

  // The preview below records the request state, unredacted, as in spans mode.
  const jevState = buildJevState(spansJsonl, { transcript: params.transcript });
  const result = await tracedSystemOne(
    {
      model,
      questions,
      statePreview: JSON.stringify(jevState.state),
      stateStats: jevState.stats,
    },
    () =>
      callSystemOne({
        apiKey: providerConfig.key,
        baseUrl,
        model,
        state: jevState.state,
        questions,
        deadlineMs: timeoutMs,
      }),
  );

  return {
    ...decisionFinding(result.answers.gate.noul, result.answers.label),
    inferenceCost: 0,
    inferenceCalls: [
      {
        input: result.usage.inputTokens,
        output: result.usage.outputTokens,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cost: 0,
      },
    ],
    inferenceInputTokens: result.usage.inputTokens,
    inferenceOutputTokens: result.usage.outputTokens,
    inferenceSource: "byok",
    inferenceModel: model,
    inferenceProvider: LLMAdapter.TYPESAFE,
  };
}
