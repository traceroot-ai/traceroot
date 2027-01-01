import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import * as piAgentCore from "@earendil-works/pi-agent-core";
import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
import { withProviderNetworkPolicy } from "@traceroot/core/provider-url";
import {
  ADAPTER_TO_PI_AI,
  BEDROCK_USE_DEFAULT_CREDENTIALS,
  isValidProviderCredential,
  ModelSource,
} from "@traceroot/core/llm-providers";
import { applyCapturePolicy } from "@traceroot/core/capture-policy";
import { withheldOutputText } from "@traceroot/core/capture-note";
import { instrumentPiAgentCore, type ToolIoCaptureContext } from "@traceroot-ai/traceroot";
import {
  byokProviderMissingMessage,
  resolvePiModel,
  fetchProviderConfig,
  invalidateProviderConfigCache,
} from "@traceroot/core/model-resolver";
import { REGISTRY } from "@traceroot-ai/tools";
import { SessionManager, type Persist, type TurnAttribution } from "./session.js";
import { automatedRcaMessage, messagesToLlm } from "./automated-rca.js";
import { createWritePolicyHook } from "./tools/write-policy.js";
import { captureLlmContent, TRUNCATED_ATTRIBUTE } from "./llm-content.js";
import { agentCaptureInput } from "./capture-input.js";
import { recordToolSpan, currentCaptureState } from "./self-trace.js";

// Process-global, idempotent: patches Agent.prototype once. Spans only land inside an
// active withAgentTrace() context; outside one the instrumentation opens roots that
// the SDK drops as unattributed (no project id), so this is safe to install unconditionally.
//
// agentSpan is 'unless-nested': withAgentTrace opens the run's root (pi-mono)
// and records the prompt and the answer on it, so the SDK's own Agent.prompt
// span would only sit between that root and the LLM spans with nothing of its
// own to show (review feedback, 2026-09-16). The LLM and tool spans hang
// directly off the root instead.
//
// captureContent is a function, not `true`: the boolean form stamps the raw
// prompt and assistant text on the child LLM spans, bypassing the redaction and
// cap the root span's I/O (self-trace.ts) and the persisted tool I/O (capture
// policy) go through — a secret withheld from a tool span would reappear
// verbatim once the model quoted it. captureLlmContent renders each model
// call's input and output through the same policy first (llm-content.ts).
// Charge the run's SPAN budget (currentCaptureState() — one accumulator for
// the whole run, shared across the args and result sides of every tool call
// so the per-run cap holds across calls, not just within one). This is
// deliberately independent of the StreamPersister's row budget: the same
// tool event is captured once for the span and once for the persisted row,
// and each sink is bounded by perRunBytes on its own rather than splitting
// one shared budget between them. Undefined outside a run (SDK used standalone).
function policed(toolName: string, args: unknown, result: unknown, ctx: ToolIoCaptureContext) {
  const c = applyCapturePolicy(
    agentCaptureInput(toolName, args, result),
    currentCaptureState() ?? { spentBytes: 0 },
  );
  // The span says when its I/O was cut to fit (per-step cap) and when the
  // run's budget was spent before this call (design B7/B8), so a query or
  // the viewer can key on the attribute instead of scanning the text.
  if (c.truncated) ctx.attributes[TRUNCATED_ATTRIBUTE] = true;
  if (c.withheld === "budget") ctx.attributes[BUDGET_EXCEEDED_ATTRIBUTE] = true;
  return c;
}

/** The attribute a tool span carries when the run's capture budget was already spent (design B8). */
export const BUDGET_EXCEEDED_ATTRIBUTE = "traceroot.capture_budget_exceeded";

instrumentPiAgentCore(piAgentCore, {
  agentSpan: "unless-nested",
  captureContent: captureLlmContent,
  captureToolIo: {
    args: (toolName, args, ctx) => policed(toolName, args, undefined, ctx).args,
    result: (toolName, result, ctx) => {
      const c = policed(toolName, undefined, result, ctx);
      // A withheld result is described in the reader's terms (what is missing
      // and why), the same wording the persisted chat step shows — never the
      // policy's bare verdict, which reads as an error in the trace viewer. A
      // kept structured result is serialised for the span attribute.
      return c.result === undefined
        ? withheldOutputText(c)
        : typeof c.result === "string"
          ? c.result
          : JSON.stringify(c.result);
    },
  },
  onToolSpan: recordToolSpan,
});

// Resolve the destination and its credentials together. Only a system model
// can use the server's API keys.
async function resolveAgentModel({ model, source, workspaceId, providerName }: AgentRunnerConfig) {
  if (source === undefined || source === ModelSource.SYSTEM) {
    return { model: resolvePiModel(model, null), getApiKey: getEnvApiKey };
  }
  if (source !== ModelSource.BYOK) throw new Error("Unknown model source");
  if (!providerName?.trim()) throw new Error("A BYOK provider name is required");
  const providerConfig = await fetchProviderConfig(workspaceId, providerName);
  if (!providerConfig) throw new Error(byokProviderMissingMessage(providerName));

  const { adapter, key } = providerConfig;
  if (!isValidProviderCredential(adapter, key)) {
    throw new Error("Invalid BYOK provider credential");
  }
  const expectedProvider = ADAPTER_TO_PI_AI[adapter];
  return {
    model: resolvePiModel(model, providerConfig),
    // The SDK calls this before every model request. Never look up a new
    // key for the old endpoint if the row changes during a turn.
    getApiKey: async (provider: string) => {
      if (provider !== expectedProvider) {
        throw new Error("BYOK provider does not match the selected model");
      }
      // Only native Bedrock may use the AWS credential chain. An empty key
      // on other transports would let the SDK read the server's environment.
      return key === BEDROCK_USE_DEFAULT_CREDENTIALS ? undefined : key;
    },
  };
}

// Agent cache: one Agent per conversation session
interface CachedAgent extends Pick<
  AgentRunnerConfig,
  "workspaceId" | "model" | "providerName" | "source"
> {
  agent: Agent;
}
const sessionAgents = new Map<string, CachedAgent>();
const sessionManagers = new Map<string, SessionManager>();

export interface AgentRunnerConfig {
  sessionId: string;
  projectId: string;
  workspaceId: string;
  userId: string;
  persist?: Persist;
  systemPrompt: string;
  tools: AgentTool<any>[];
  model?: string;
  providerName?: string; // BYOK provider name
  source?: ModelSource; // where the model comes from
}

export interface AgentEventHandler {
  onEvent: (event: AgentEvent) => void;
  onError: (error: Error) => void;
  onDone: () => void;
}

/**
 * Get or create an Agent + SessionManager for a conversation session.
 */
export async function getOrCreateAgent(config: AgentRunnerConfig): Promise<{
  agent: Agent;
  sessionManager: SessionManager;
}> {
  const cached = sessionAgents.get(config.sessionId);
  const existingManager = sessionManagers.get(config.sessionId);

  // Return cached agent if model hasn't changed. Tools close over
  // per-request context (projectId from the URL, the current executor), and
  // the agent cache outlives it — a stale closure would aim write tools at
  // the wrong project — so refresh the tools with this request's closures.
  // The system prompt carries the same per-request context (current
  // trace/session/project) and pi-agent-core reads state.systemPrompt at
  // prompt time, so refresh it the same way — a stale prompt would have the
  // model reason about one context while its tools bind to another.
  if (
    cached &&
    existingManager &&
    cached.workspaceId === config.workspaceId &&
    cached.model === config.model &&
    cached.providerName === config.providerName &&
    cached.source === config.source
  ) {
    cached.agent.state.tools = config.tools;
    cached.agent.state.systemPrompt = config.systemPrompt;
    return { agent: cached.agent, sessionManager: existingManager };
  }

  sessionAgents.delete(config.sessionId);
  const { model, getApiKey } = await resolveAgentModel(config);
  console.log(
    `[Agent] Using model="${config.model || "claude-sonnet-4-5"}" source=${config.source || ModelSource.SYSTEM} provider=${config.providerName || "—"}`,
    JSON.stringify(model),
  );

  const agent = new Agent({
    initialState: {
      systemPrompt: config.systemPrompt,
      model,
      thinkingLevel: "off",
      tools: config.tools,
    },
    convertToLlm: messagesToLlm,
    // Session-bound so confirm-class writes can park against this session's
    // live run channel and wait for the user's decision.
    beforeToolCall: createWritePolicyHook(REGISTRY, { sessionId: config.sessionId }),
    getApiKey,
  });

  // Wrap the agent SDK's own stream function, preserving its pinned pi-ai version.
  const streamFn = agent.streamFn;
  agent.streamFn = (...args) => withProviderNetworkPolicy(() => streamFn(...args));

  const sessionManager = new SessionManager(config.sessionId, config.persist);

  // Load existing conversation history
  const agentMessages = await sessionManager.buildContext();
  if (agentMessages.length > 0) {
    // pi-agent-core 0.74.0 dropped `replaceMessages` in favor of direct state
    // assignment. Semantically equivalent — sets the agent's message history.
    agent.state.messages = agentMessages;
  }

  sessionAgents.set(config.sessionId, {
    agent,
    workspaceId: config.workspaceId,
    model: config.model,
    providerName: config.providerName,
    source: config.source,
  });
  if (!existingManager) {
    sessionManagers.set(config.sessionId, sessionManager);
  }
  return { agent, sessionManager: existingManager || sessionManager };
}

/**
 * Run a user message through the agent with event streaming.
 */
export async function runAgent(
  agent: Agent,
  userMessage: string,
  handler: AgentEventHandler,
  turnKind: TurnAttribution["turnKind"] = "chat",
): Promise<void> {
  const unsubscribe = agent.subscribe((event: AgentEvent) => {
    try {
      handler.onEvent(event);
    } catch (err) {
      console.error("[Agent] Error in event handler:", err);
    }
  });

  try {
    if (turnKind === "rca_execution") {
      await agent.prompt(automatedRcaMessage(userMessage, Date.now()));
    } else {
      await agent.prompt(userMessage);
    }
    handler.onDone();
  } catch (error) {
    handler.onError(error instanceof Error ? error : new Error(String(error)));
  } finally {
    unsubscribe();
  }
}

/**
 * Abort the session's in-flight run, if it has one. Used by session delete:
 * the deleted session's turn has nobody left to narrate to, and every tool it
 * would still run writes into a session row that no longer exists.
 */
export function abortSessionRun(sessionId: string): void {
  sessionAgents.get(sessionId)?.agent.abort();
}

/**
 * Remove a cached agent + session manager (on session delete).
 */
export function removeAgent(sessionId: string): void {
  sessionAgents.delete(sessionId);
  sessionManagers.delete(sessionId);
}

/**
 * Invalidate cached provider config when a provider is updated or deleted.
 * Also evicts any session agents that used this provider so they re-fetch on next message.
 */
export function invalidateProviderCache(workspaceId: string, providerName: string): void {
  invalidateProviderConfigCache(workspaceId, providerName);
  // Evict session agents that may hold a stale key in their closure
  for (const [sessionId, cached] of sessionAgents) {
    if (cached.workspaceId === workspaceId && cached.providerName === providerName) {
      sessionAgents.delete(sessionId);
    }
  }
}
