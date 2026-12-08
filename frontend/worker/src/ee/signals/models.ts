import { Type } from "@earendil-works/pi-ai";
import type {
  Api,
  Message,
  Model,
  ProviderStreamOptions,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";
import { resolvePiModel } from "@traceroot/core/model-resolver";
import { ADAPTER_DEFAULT_BASE_URL, LLMAdapter } from "@traceroot/core/llm-providers";
import { tracedComplete } from "../../detection/traced-complete.js";
import {
  MalformedResponseError,
  callSystemOne,
  usageFromError,
} from "../../detection/typesafe-client.js";
import { JEV_DEFAULT_MODEL_ID } from "../../detection/jev-eval.js";
import { ASSIGN_CHAT_MODEL_ID, CHAT_TIMEOUT_MS, JEV_TIMEOUT_MS } from "./config.js";
import {
  ASSIGN_SYSTEM,
  VALIDATE_SYSTEM,
  WRITER_SYSTEM,
  assignUserText,
  jevAssignQuestion,
  jevValidateQuestions,
  validateUserText,
  writerUserText,
} from "./prompts.js";
import {
  UnusableAnswerError,
  type AssignmentModels,
  type ChatAssignAnswer,
  type ModelUsage,
  type SignalText,
} from "./types.js";

const signalTextSchema = Type.Object(
  {
    title: Type.String({ description: "Short title naming the defect and its mechanism" }),
    covers: Type.String({ description: "Which hits belong to this signal" }),
    excludes: Type.String({ description: "Nearby defects that need a different fix" }),
  },
  { additionalProperties: false },
);

const ASSIGN_TOOL: Tool = {
  name: "submit_assignment",
  description: "Submit the assignment. You MUST call this tool. Do not respond with plain text.",
  parameters: Type.Object(
    {
      choice: Type.String({ description: "The candidate id, or 'none'" }),
      reason: Type.String({ description: "One sentence on why" }),
      new_signal: Type.Union([Type.Null(), signalTextSchema], {
        description: "The new signal when choice is 'none', otherwise null",
      }),
    },
    { additionalProperties: false },
  ),
};

const WRITE_TOOL: Tool = {
  name: "submit_signal",
  description: "Submit the new signal. You MUST call this tool. Do not respond with plain text.",
  parameters: signalTextSchema,
};

const VALIDATE_TOOL: Tool = {
  name: "submit_validation",
  description: "Submit one answer per hit, in order. You MUST call this tool.",
  parameters: Type.Object(
    { accepted: Type.Array(Type.Boolean(), { description: "true if the criteria cover hit i" }) },
    { additionalProperties: false },
  ),
};

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

export function parseSignalText(v: unknown): SignalText | null {
  if (v === null || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!nonEmptyString(o.title) || !nonEmptyString(o.covers) || typeof o.excludes !== "string") {
    return null;
  }
  return { title: o.title.trim(), covers: o.covers.trim(), excludes: o.excludes.trim() };
}

export function parseAssignAnswer(args: Record<string, unknown>): ChatAssignAnswer | null {
  if (!nonEmptyString(args.choice)) return null;
  const choice = args.choice.trim();
  const newSignal = args.new_signal == null ? null : parseSignalText(args.new_signal);
  // A malformed new signal is dropped; the writer produces one instead.
  return { choice, reason: typeof args.reason === "string" ? args.reason : "", newSignal };
}

/**
 * Exactly one yes/no per text, or null (malformed). A missing answer is not a
 * "no": read as one, a single [true] for several texts would accept the new hit
 * and reject every other signal, passing validation it never ran.
 */
export function exactAnswers(answers: unknown, count: number): boolean[] | null {
  if (!Array.isArray(answers) || answers.length !== count) return null;
  return answers.every((a) => typeof a === "boolean") ? answers : null;
}

export interface SignalChatTarget {
  model: Model<Api>;
  apiKey: string;
  isByok?: boolean;
}

/**
 * Chat calls for signal assignment, criteria authoring, and validation.
 * Accepts either a raw OpenAI API key (legacy callers/tests) or any resolved
 * multi-provider `Model<Api>` target (OpenAI, Anthropic, Gemini, OpenRouter,
 * Groq/custom OpenAI-compatible BYOK, etc.).
 */
export function createChatModels(
  apiKeyOrTarget: string | SignalChatTarget,
  usage: ModelUsage[],
): AssignmentModels["chat"] {
  const target: SignalChatTarget =
    typeof apiKeyOrTarget === "string"
      ? {
          model: resolvePiModel(ASSIGN_CHAT_MODEL_ID, {
            adapter: LLMAdapter.OPENAI,
            key: apiKeyOrTarget,
            baseUrl: null,
            config: null,
          }),
          apiKey: apiKeyOrTarget,
          isByok: false,
        }
      : apiKeyOrTarget;
  const { model, apiKey } = target;
  const isByok = Boolean(target.isByok);

  async function call<T>(
    systemPrompt: string,
    userText: string,
    tool: Tool,
    parse: (args: Record<string, unknown>) => T | null,
  ): Promise<T> {
    const promptWithToolRule = `${systemPrompt}\n\nYou MUST call the \`${tool.name}\` tool directly with the required arguments. Do not call any other tool name and do not respond with plain text.`;
    const messages: Message[] = [{ role: "user", content: userText, timestamp: Date.now() }];
    let lastError = "no tool call";
    // One retry when the model answers in text, with malformed arguments, or names a non-existent tool.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
      timer.unref?.();
      try {
        const streamOpts: ProviderStreamOptions & { reasoningEffort?: string } = {
          apiKey,
          signal: controller.signal,
          toolChoice: "auto",
        };
        if (model.provider === "openai" && model.api === "openai-responses") {
          // OpenAI gpt-5.6-luna benchmarked with medium effort; omit on non-OpenAI providers.
          streamOpts.reasoningEffort = "medium";
        }
        const response = await tracedComplete(
          model,
          { systemPrompt: promptWithToolRule, messages, tools: [tool] },
          streamOpts,
        );
        if (controller.signal.aborted || response.stopReason === "aborted") {
          throw new Error(`${tool.name} timed out after ${CHAT_TIMEOUT_MS}ms`);
        }
        usage.push({
          model: response.model ?? model.id,
          provider: response.provider ?? model.provider,
          isByok,
          inputTokens: response.usage?.input ?? 0,
          outputTokens: response.usage?.output ?? 0,
          cost: response.usage?.cost?.total ?? 0,
        });
        if (response.stopReason === "error") {
          const msg = response.errorMessage || "provider error";
          const wrongToolValidation = /tool call validation failed|not in request\.tools/i.test(
            msg,
          );
          if (wrongToolValidation && attempt < 2) {
            lastError = msg;
            messages.push({
              role: "user",
              content: `The only available tool is named \`${tool.name}\`. Call \`${tool.name}\` with every required field filled in.`,
              timestamp: Date.now(),
            });
            continue;
          }
          throw new Error(`${tool.name}: ${msg}`);
        }
        const toolCall = response.content.find(
          (c): c is ToolCall => c.type === "toolCall" && c.name === tool.name,
        );
        const parsed = toolCall ? parse(toolCall.arguments as Record<string, unknown>) : null;
        if (parsed !== null) return parsed;
        lastError = toolCall ? "malformed tool arguments" : "no tool call";
        // The response may contain toolUse blocks without a matching toolResult.
        // Do not replay that invalid pair on the repair attempt; the original
        // user request remains in history and the correction is appended below.
        messages.push({
          role: "user",
          content: `You must call ${tool.name} with every field filled in. Do not respond with text.`,
          timestamp: Date.now(),
        });
      } finally {
        clearTimeout(timer);
      }
    }
    throw new UnusableAnswerError(`${model.id} ${tool.name}: ${lastError}`);
  }

  return {
    assign: (material, candidates) =>
      call(ASSIGN_SYSTEM, assignUserText(material, candidates), ASSIGN_TOOL, parseAssignAnswer),
    write: (material, candidates) =>
      call(WRITER_SYSTEM, writerUserText(material, candidates), WRITE_TOOL, parseSignalText),
    validate: (covers, excludes, texts) =>
      call(VALIDATE_SYSTEM, validateUserText(covers, excludes, texts), VALIDATE_TOOL, (args) =>
        exactAnswers(args.accepted, texts.length),
      ),
  };
}

/** Jev calls on traceroot's own TypeSafe key. Usage is recorded as ours, not BYOK. */
export function createJevModels(
  apiKey: string,
  usage: ModelUsage[],
): NonNullable<AssignmentModels["jev"]> {
  const baseUrl = ADAPTER_DEFAULT_BASE_URL[LLMAdapter.TYPESAFE];
  const model = JEV_DEFAULT_MODEL_ID;
  const record = (u: { inputTokens: number; outputTokens: number } | null) => {
    if (u) usage.push({ model, provider: LLMAdapter.TYPESAFE, isByok: false, cost: 0, ...u });
  };

  async function ask<Q extends Parameters<typeof callSystemOne>[0]["questions"]>(
    state: Record<string, string>,
    questions: Q,
  ) {
    try {
      const result = await callSystemOne({
        apiKey,
        baseUrl,
        model,
        state,
        questions,
        deadlineMs: JEV_TIMEOUT_MS,
      });
      record(result.usage);
      return result.answers;
    } catch (err) {
      // TypeSafe bills a response we reject; keep its tokens findable.
      record(usageFromError(err));
      throw err instanceof MalformedResponseError ? new UnusableAnswerError(err.message) : err;
    }
  }

  return {
    async assign(material, candidates) {
      const answers = await ask({ hit: material }, jevAssignQuestion(candidates));
      return { choice: answers.signal.choice, probabilities: answers.signal.probabilities };
    },
    async validate(covers, excludes, texts) {
      const state: Record<string, string> = {
        criteria: `covers: ${covers}\nexcludes: ${excludes}`,
      };
      texts.forEach((t, i) => (state[`hit_${i}`] = t));
      const answers = await ask(state, jevValidateQuestions(texts.length));
      return texts.map((_, i) => answers[`hit_${i}`].noul >= 0.5);
    },
  };
}
