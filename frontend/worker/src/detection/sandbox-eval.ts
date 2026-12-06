import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
// complete() goes through the tracing wrapper: inside a detector self-trace
// scope the call is recorded as a real LLM span; otherwise pure passthrough.
import { tracedComplete as complete } from "./traced-complete.js";
import type { Message, ToolCall, ProviderStreamOptions } from "@earendil-works/pi-ai";
import {
  byokProviderMissingMessage,
  findByokKeyForPiProvider,
  fetchProviderConfig,
  resolvePiModel,
  isSystemModelId,
  type ProviderModelConfig,
} from "@traceroot/core/model-resolver";
import {
  DETECTOR_SYSTEM_DEFAULT_MODEL_ID,
  DETECTOR_SYSTEM_FALLBACK_MODEL_ID,
  isDecisionAdapter,
  ADAPTER_CONFIG,
  LLMAdapter,
  decisionModelAlias,
} from "@traceroot/core/llm-providers";
import { buildSubmitResultTool, type SubmitResultInput } from "./submit-result-tool.js";
import { buildJudgeInput, JUDGE_INPUT_FORMAT_NOTE, type JudgeInput } from "./judge-input.js";
import { runJevDetection, JEV_DEFAULT_MODEL_ID } from "./jev-eval.js";
import { usageFromError } from "./typesafe-client.js";
import { decisionsCostFromError, runOpenAIDecisionDetection } from "./openai-decision-eval.js";
import { decisionsUsageFromError } from "./openai-decisions-client.js";

export interface DetectorConfig {
  id: string;
  name: string;
  prompt: string;
  outputSchema: ReadonlyArray<unknown>;
  detectionModel?: string | null;
  detectionProvider?: string | null;
  detectionSource?: "system" | "byok" | null;
  template?: string | null;
}

export interface EvalResult {
  identified: boolean;
  summary: string;
  data: Record<string, unknown>;
  error?: string;
  /** Sum of `response.usage.cost.total` (USD) across attempts; 0 on early-exit error paths. */
  inferenceCost: number;
  /** Sum of `response.usage.input` tokens across attempts. */
  inferenceInputTokens: number;
  /** Sum of `response.usage.output` tokens across attempts. */
  inferenceOutputTokens: number;
  /** Source attribution for billing — preserved on error paths so failures still attribute. */
  inferenceSource: "system" | "byok";
  /** Model id reported by pi-ai (e.g. "gpt-6-luna"); null on early-exit error paths. */
  inferenceModel: string | null;
  /** Provider key reported by pi-ai (e.g. "anthropic"); null on early-exit error paths. */
  inferenceProvider: string | null;
  /**
   * The eval priced the call itself (the Decisions API: output free, cache
   * split), so the run processor must not re-price a zero cost from the token
   * counts.
   */
  skipCostFallback?: boolean;
}

const MAX_ATTEMPTS = 2;
const MIN_RETRY_BUDGET_CHARS = 3_000;
const RESERVE_PROMPT_AND_TOOL_TOKENS = 1_200;

/**
 * Resolve the effective char budget for the trace body: honors an explicit
 * DETECTOR_JUDGE_BUDGET_CHARS override (up to SAFETY_TRUNCATE_CHARS) and shrinks
 * cleanly for models with a smaller contextWindow.
 */
export function resolveJudgeBudgetChars(
  contextWindow?: number,
  envBudgetRaw: string | undefined = process.env.DETECTOR_JUDGE_BUDGET_CHARS,
): number {
  let budget = SAFETY_TRUNCATE_CHARS;
  const envBudget = Number(envBudgetRaw);
  if (Number.isFinite(envBudget) && envBudget > 0) {
    budget = Math.min(budget, Math.floor(envBudget));
  }
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    const reserve = Math.min(3_000, Math.floor(contextWindow * 0.25));
    const windowCap = Math.max(MIN_RETRY_BUDGET_CHARS, Math.floor((contextWindow - reserve) * 3.2));
    budget = Math.min(budget, windowCap);
  }
  return budget;
}

function isRequestTooLargeError(message: string): boolean {
  return /\b413\b|request too large|payload too large|tokens per minute|token limit|context[_ ]length[_ ]exceeded|maximum context length/i.test(
    message,
  );
}

function computeRetryBudgetChars(errorMessage: string, currentLength: number): number {
  const limitMatch = /\bLimit\s+(\d+)\b/i.exec(errorMessage);
  if (limitMatch) {
    const limitTokens = Number(limitMatch[1]);
    if (Number.isFinite(limitTokens) && limitTokens > RESERVE_PROMPT_AND_TOOL_TOKENS) {
      const tokenBasedChars = Math.floor((limitTokens - RESERVE_PROMPT_AND_TOOL_TOKENS) * 2.5);
      return Math.max(
        MIN_RETRY_BUDGET_CHARS,
        Math.min(tokenBasedChars, Math.floor(currentLength * 0.75)),
      );
    }
  }
  return Math.max(MIN_RETRY_BUDGET_CHARS, Math.floor(currentLength * 0.45));
}
/**
 * Hard character cap on per-trace context sent to the judge, kept as a last
 * guard behind buildJudgeInput's own budget of the same size.
 * ~37k tokens at 4 chars/token: under 20% of a 200k-token window, the smallest
 * among the system models a detector can run on, leaving generous headroom for the system prompt + tool definitions + response budget.
 */
export const SAFETY_TRUNCATE_CHARS = 150_000;
/** Fallback per-attempt timeout when DETECTOR_EVAL_TIMEOUT_MS is unset or invalid. */
export const DEFAULT_DETECTOR_EVAL_TIMEOUT_MS = 60_000;
/** Node's setTimeout max delay; larger values clamp to 1ms (an instant abort). */
export const MAX_DETECTOR_EVAL_TIMEOUT_MS = 2_147_483_647;

/**
 * Parse DETECTOR_EVAL_TIMEOUT_MS into a per-attempt cap (ms) on one complete() call.
 * Falls back to the default for anything that would break the watchdog — unset/empty,
 * non-numeric, non-finite, non-positive, or above the Node timer max — since each of
 * those would otherwise abort every eval immediately. Read at call time so the
 * deployed value is honored and tests can vary it.
 */
export function parseDetectorEvalTimeoutMs(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_DETECTOR_EVAL_TIMEOUT_MS
    ? parsed
    : DEFAULT_DETECTOR_EVAL_TIMEOUT_MS;
}

/**
 * `tool_choice` value sent to every provider for detector eval.
 *
 * We use `"auto"` universally instead of per-protocol forcing values.
 * Stronger values (`"required"` / `"any"`) trip on real-world quirks:
 *   - OpenAI-compatible providers (Moonshot, DeepSeek-reasoner) reject `"required"`
 *     when thinking is on: `400 tool_choice 'required' is incompatible with thinking enabled`
 *   - `openai-responses` / `azure-openai-responses` only accept `"auto"` per spec
 *
 * Reliability comes from the strict system prompt + retry-once-on-plain-text loop,
 * not from a protocol-level force flag.
 */
const TOOL_CHOICE = "auto";

function errorResult(
  message: string,
  source: "system" | "byok",
  inferenceCost = 0,
  inferenceInputTokens = 0,
  inferenceOutputTokens = 0,
  inferenceModel: string | null = null,
  inferenceProvider: string | null = null,
): EvalResult {
  return {
    identified: false,
    summary: "Analysis failed",
    data: {},
    error: message,
    inferenceCost,
    inferenceInputTokens,
    inferenceOutputTokens,
    inferenceSource: source,
    inferenceModel,
    inferenceProvider,
  };
}

/**
 * Resolve the API key for a detector eval call.
 *   1. BYOK source → the explicit row's decrypted key (in `providerConfig`)
 *   2. System source → env var (pi-ai owns the provider→env-var mapping)
 *   3. System source fallback → any enabled BYOK row in the workspace whose
 *      adapter is that provider itself. OpenAI-compatible adapters (DeepSeek,
 *      xAI, …) don't count: a system model calls the provider's own endpoint.
 */
export async function resolveDetectorApiKey(
  workspaceId: string,
  providerConfig: ProviderModelConfig | null,
  piProvider: string,
): Promise<string | null> {
  if (providerConfig) return providerConfig.key;

  const envKey = getEnvApiKey(piProvider);
  if (envKey) return envKey;

  return findByokKeyForPiProvider(workspaceId, piProvider, { nativeOnly: true });
}

/**
 * Run LLM detection for a single trace.
 * spansJsonl is the content of the trace's spans.jsonl file.
 * The LLM must call submit_result; plain-text responses trigger one retry.
 */
export async function runDetectionForTrace(params: {
  traceId: string;
  spansJsonl: string;
  /** Returns the trace's judge input, shared by its detectors; built here when absent. */
  getJudgeInput?: () => JudgeInput;
  detector: DetectorConfig;
  workspaceId: string;
}): Promise<EvalResult> {
  const { traceId, spansJsonl, detector, workspaceId } = params;
  // A null source means "never set" — legacy rows, and API clients that
  // omitted the field. Every UI path writes "system" and reads null back as
  // "system", so treat it as system here too. Unpinned detectors screen on the
  // fixed default, or on the fixed fallback when no OpenAI key resolves.
  const source = detector.detectionSource ?? "system";

  // 1. BYOK config
  let providerConfig: ProviderModelConfig | null = null;
  if (source === "byok") {
    if (!detector.detectionProvider) {
      return errorResult("BYOK detector has no detectionProvider", source);
    }
    providerConfig = await fetchProviderConfig(workspaceId, detector.detectionProvider);
    if (!providerConfig) {
      return errorResult(byokProviderMissingMessage(detector.detectionProvider), source);
    }
    // A decision alias names one adapter; on any other it would reach that
    // provider's chat models or Jev under a model id they don't serve.
    const decisionAlias = decisionModelAlias(detector.detectionModel);
    if (decisionAlias && providerConfig.adapter !== decisionAlias.adapter) {
      return errorResult(
        `Model "${detector.detectionModel}" runs only on ` +
          `${ADAPTER_CONFIG[decisionAlias.adapter].label} providers`,
        source,
      );
    }
    // A decision-model provider (TypeSafe) is judged by Jev, not a chat LLM.
    if (isDecisionAdapter(providerConfig.adapter)) {
      try {
        return await runJevDetection({
          spansJsonl,
          detector,
          providerConfig,
          timeoutMs: parseDetectorEvalTimeoutMs(process.env.DETECTOR_EVAL_TIMEOUT_MS),
        });
      } catch (err) {
        // TypeSafe bills a 200 whose answers we then reject, and the thrown
        // error carries those tokens. Attribute them as the LLM path does, so
        // the billed call still gets a usage row instead of being dropped.
        const usage = usageFromError(err);
        return errorResult(
          err instanceof Error ? err.message : String(err),
          source,
          0,
          usage?.inputTokens ?? 0,
          usage?.outputTokens ?? 0,
          usage ? detector.detectionModel || JEV_DEFAULT_MODEL_ID : null,
          usage ? LLMAdapter.TYPESAFE : null,
        );
      }
    }
    // An OpenAI decision alias (gpt-6-luna-decisions) is judged by the
    // Decisions API, not a chat model.
    if (decisionAlias) {
      try {
        return await runOpenAIDecisionDetection({
          spansJsonl,
          detector,
          providerConfig,
          timeoutMs: parseDetectorEvalTimeoutMs(process.env.DETECTOR_EVAL_TIMEOUT_MS),
        });
      } catch (err) {
        // A refusal or rejected answer is still billed; keep its usage, and
        // the cost the eval priced it at (the one its span records).
        const usage = decisionsUsageFromError(err);
        return {
          ...errorResult(
            err instanceof Error ? err.message : String(err),
            source,
            usage ? (decisionsCostFromError(err) ?? 0) : 0,
            usage?.inputTokens ?? 0,
            usage?.outputTokens ?? 0,
            usage ? decisionAlias.model : null,
            usage ? decisionAlias.adapter : null,
          ),
          skipCostFallback: true,
        };
      }
    }
  }

  // 2. Resolve model
  const modelId =
    detector.detectionModel ?? (source === "system" ? DETECTOR_SYSTEM_DEFAULT_MODEL_ID : undefined);

  // A retired or invented id resolves to an unrelated fallback rather than
  // failing, which would screen on a model nobody chose while every surface
  // shows the pinned one. A failed run is visible; a substitution is not.
  if (!providerConfig && modelId && !isSystemModelId(modelId)) {
    return errorResult(`Detection model "${modelId}" is not a known system model`, source);
  }

  let model = resolvePiModel(modelId, providerConfig);

  // 3. Resolve API key (BYOK row → env var → workspace BYOK scan)
  let apiKey = await resolveDetectorApiKey(workspaceId, providerConfig, model.provider);
  // Only an unpinned detector falls back; a pinned one fails visibly instead
  // of screening on a model nobody chose.
  if (!apiKey && source === "system" && !detector.detectionModel) {
    model = resolvePiModel(DETECTOR_SYSTEM_FALLBACK_MODEL_ID, null);
    apiKey = await resolveDetectorApiKey(workspaceId, null, model.provider);
  }
  if (!apiKey) {
    return errorResult(`No API key configured for provider "${model.provider}"`, source);
  }

  // 4. Build prompt + tool
  const submitTool = buildSubmitResultTool(detector.outputSchema);
  const systemPrompt = `You are a production monitoring assistant analyzing AI agent traces.
You are evaluating one trace to determine if it exhibits the problem described below.

RULES:
- Read the spans carefully.
- You MUST call the submit_result tool to complete your analysis. Plain text responses are rejected.
- identified=true means you found the problem. identified=false means the trace is clean.
- summary must be one sentence. If identified=true, describe what you found. If false, state why it is clean.
- data fields are only required when identified=true.

${JUDGE_INPUT_FORMAT_NOTE}`;

  const initialBudgetChars = resolveJudgeBudgetChars(model.contextWindow);
  let judgeInput =
    params.getJudgeInput?.() ??
    buildJudgeInput(traceId, spansJsonl, { budgetChars: initialBudgetChars });
  if (judgeInput.text.length > initialBudgetChars) {
    judgeInput = buildJudgeInput(traceId, spansJsonl, { budgetChars: initialBudgetChars });
  }
  console.log(
    `[sandbox-eval] judge input for trace ${traceId}: ${JSON.stringify(judgeInput.stats)}`,
  );

  const buildUserText = (input: JudgeInput): string => `DETECTOR: ${detector.name}

WHAT TO DETECT:
${detector.prompt}

TRACE ID: ${traceId}

TRACE:
${input.text.slice(0, SAFETY_TRUNCATE_CHARS)}`;

  // 5. Single-shot complete() with retry-once-on-text-response and 1-time 413 shrink-and-retry
  let messages: Message[] = [
    { role: "user", content: buildUserText(judgeInput), timestamp: Date.now() },
  ];
  let lastError: string | undefined;
  let inferenceCost = 0;
  let inferenceInputTokens = 0;
  let inferenceOutputTokens = 0;
  let inferenceModel: string | null = null;
  let inferenceProvider: string | null = null;
  let retriedWithSmallerBudget = false;
  let textOnlyAttempts = 0;

  // Per-attempt cap, read at call time so the deployed value is honored.
  const timeoutMs = parseDetectorEvalTimeoutMs(process.env.DETECTOR_EVAL_TIMEOUT_MS);
  const timeoutMessage = `detector eval timed out after ${timeoutMs}ms (model=${model.id}, api=${model.api})`;

  while (textOnlyAttempts < MAX_ATTEMPTS) {
    // Fresh controller per attempt. The signal is what cancels the underlying
    // provider fetch (pi-ai forwards it); a timer alone can't. Declared outside the
    // try so the catch can tell a timeout (signal.aborted) from a real error. A
    // timeout is TERMINAL — every abort branch breaks, so a hung provider is hit once.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    try {
      const options: ProviderStreamOptions = {
        apiKey,
        toolChoice: TOOL_CHOICE,
        signal: controller.signal,
      };
      const response = await complete(
        model,
        { systemPrompt, messages, tools: [submitTool] },
        options,
      );

      // pi-ai may RESOLVE an aborted call with stopReason "aborted" rather than
      // throwing. Treat it as a terminal timeout — not a missing-submit_result retry.
      if (controller.signal.aborted || response.stopReason === "aborted") {
        lastError = timeoutMessage;
        break;
      }

      inferenceCost += response.usage?.cost?.total ?? 0;
      inferenceInputTokens += response.usage?.input ?? 0;
      inferenceOutputTokens += response.usage?.output ?? 0;
      inferenceModel = response.model ?? inferenceModel;
      inferenceProvider = response.provider ?? inferenceProvider;

      const toolCall = response.content.find(
        (c): c is ToolCall => c.type === "toolCall" && c.name === "submit_result",
      );
      if (toolCall) {
        const args = toolCall.arguments as Partial<SubmitResultInput>;
        return {
          identified: Boolean(args.identified),
          summary: typeof args.summary === "string" ? args.summary : "",
          data: (args.data as Record<string, unknown>) ?? {},
          inferenceCost,
          inferenceInputTokens,
          inferenceOutputTokens,
          inferenceSource: source,
          inferenceModel,
          inferenceProvider,
        };
      }

      // pi-ai swallows API failures into the assistant message with
      // stopReason="error" + an errorMessage field. If the failure is 413 /
      // request-too-large and the trace can still be compacted further, rebuild
      // judgeInput at a tighter budget and retry once; otherwise fail immediately.
      if (response.stopReason === "error") {
        lastError = response.errorMessage || `provider error (model=${model.id}, api=${model.api})`;
        if (
          !retriedWithSmallerBudget &&
          isRequestTooLargeError(lastError) &&
          judgeInput.text.length > MIN_RETRY_BUDGET_CHARS
        ) {
          const nextBudget = computeRetryBudgetChars(lastError, judgeInput.text.length);
          if (nextBudget < judgeInput.text.length) {
            retriedWithSmallerBudget = true;
            judgeInput = buildJudgeInput(traceId, spansJsonl, { budgetChars: nextBudget });
            messages = [
              {
                role: "user",
                content: buildUserText(judgeInput),
                timestamp: Date.now(),
              },
            ];
            console.warn(
              `[sandbox-eval] Request too large for trace ${traceId}; shrinking judge input budget to ${nextBudget} chars (${JSON.stringify(judgeInput.stats)}) and retrying`,
            );
            continue;
          }
        }
        console.warn(
          `[sandbox-eval] Provider error on attempt ${textOnlyAttempts + 1} (model=${model.id}, api=${model.api}): ${lastError}`,
        );
        break;
      }

      // Plain text — log enough to diagnose provider tool-calling compliance,
      // then append the full assistant turn + a stricter reminder; retry once.
      textOnlyAttempts++;
      console.warn(
        `[sandbox-eval] No submit_result on attempt ${textOnlyAttempts} (model=${model.id}, api=${model.api}, stopReason=${response.stopReason}). content=${JSON.stringify(response.content).slice(0, 600)}`,
      );
      if (textOnlyAttempts >= MAX_ATTEMPTS) break;
      messages.push(response);
      messages.push({
        role: "user",
        content: "You must call submit_result. Do not respond with text.",
        timestamp: Date.now(),
      });
    } catch (err) {
      // A thrown AbortError (transports that reject rather than resolve) is the
      // same terminal timeout; anything else is a genuine error. Either way, stop.
      lastError = controller.signal.aborted
        ? timeoutMessage
        : err instanceof Error
          ? err.message
          : String(err);
      break;
    } finally {
      clearTimeout(timeout);
    }
  }

  return errorResult(
    lastError ?? "LLM did not call submit_result after retry",
    source,
    inferenceCost,
    inferenceInputTokens,
    inferenceOutputTokens,
    inferenceModel,
    inferenceProvider,
  );
}
