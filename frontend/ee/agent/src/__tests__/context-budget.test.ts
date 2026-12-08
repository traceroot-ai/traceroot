import { describe, expect, it, afterEach, vi } from "vitest";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { ModelSource } from "@traceroot/core";
import {
  compactMessagesForBudget,
  createRateLimitRetryStreamFn,
  estimateMessageTokens,
  estimateToolSchemaTokens,
  getRcaSystemPrompt,
  isTransientRateLimitError,
  parseRateLimitDelayMs,
  resolveInputTokenBudget,
  selectRcaTools,
} from "../context-budget.js";

function makeTool(name: string, extraChars = 0): AgentTool {
  return {
    name,
    label: name,
    description: `${name} description ${"x".repeat(extraChars)}`,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: `id param ${"y".repeat(extraChars)}` },
      },
      required: ["id"],
    },
    execute: async () => ({ content: [], details: undefined }),
  } as unknown as AgentTool;
}

function userMsg(text: string): UserMessage {
  return { role: "user", content: text, timestamp: 1 };
}

function assistantToolCall(id: string, name: string, text = ""): AssistantMessage {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "toolCall" as const, id, name, arguments: { path: "/workspace/file" } },
    ],
    api: "openai-completions",
    provider: "openai",
    model: "qwen/qwen3.8-27b",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 2,
  };
}

function toolResultMsg(id: string, name: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  };
}

describe("resolveInputTokenBudget", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("caps Groq BYOK models appropriately (Qwen OTPM 750 vs general 1500/6200)", () => {
    const qwenBudget = resolveInputTokenBudget({
      model: {
        id: "qwen/qwen3.8-27b",
        contextWindow: 200_000,
        baseUrl: "https://api.groq.com/openai/v1",
      },
      source: ModelSource.BYOK,
      providerName: "Groq",
    });
    expect(qwenBudget.maxInputTokens).toBe(5_400);
    expect(qwenBudget.maxOutputTokens).toBe(750);
    expect(qwenBudget.staleToolResultChars).toBe(800);

    const gptOssBudget = resolveInputTokenBudget({
      model: {
        id: "openai/gpt-oss-120b",
        contextWindow: 131_072,
        baseUrl: "https://api.groq.com/openai/v1",
      },
      source: ModelSource.BYOK,
      providerName: "Groq",
    });
    expect(gptOssBudget.maxInputTokens).toBe(6_200);
    expect(gptOssBudget.maxOutputTokens).toBe(1_500);
  });

  it("honors AGENT_GROQ_MAX_INPUT_TOKENS override", () => {
    vi.stubEnv("AGENT_GROQ_MAX_INPUT_TOKENS", "4200");
    const budget = resolveInputTokenBudget({
      model: { id: "llama-3.3-70b-versatile", contextWindow: 128_000 },
      source: ModelSource.BYOK,
      providerName: "Groq",
    });
    expect(budget.maxInputTokens).toBe(4_200);
  });
});

describe("compactMessagesForBudget", () => {
  it("compacts old tool results first without breaking assistant/toolResult pairing", () => {
    const tools = [makeTool("download_traces"), makeTool("read"), makeTool("bash")];
    const systemPrompt = getRcaSystemPrompt({ projectId: "p1", traceId: "trace-1" });
    const budget = resolveInputTokenBudget({
      providerName: "Groq",
      source: ModelSource.BYOK,
      model: { contextWindow: 200_000 },
    });

    const messages: AgentMessage[] = [
      userMsg("Analyze Trace ID: trace-1 and report root cause."),
      assistantToolCall("tc-1", "read"),
      toolResultMsg("tc-1", "read", `SPAWN_START\n${"a".repeat(6_000)}\nSPAWN_END`),
      assistantToolCall("tc-2", "bash"),
      toolResultMsg("tc-2", "bash", `LIST_START\n${"b".repeat(6_000)}\nLIST_END`),
      assistantToolCall("tc-3", "bash"),
      toolResultMsg("tc-3", "bash", `LATEST_ERR: HTTP 500 timeout`),
    ];

    const compacted = compactMessagesForBudget(messages, {
      systemPrompt,
      tools,
      budget,
    });

    const totalEstimated =
      Math.ceil(systemPrompt.length / 2.75) +
      estimateToolSchemaTokens(tools) +
      32 +
      compacted.reduce((acc, m) => acc + estimateMessageTokens(m), 0);

    expect(totalEstimated).toBeLessThanOrEqual(budget.maxInputTokens);
    // Initial prompt and latest turn must remain present
    expect(compacted[0]?.role).toBe("user");
    const last = compacted[compacted.length - 1] as ToolResultMessage;
    expect(last.role).toBe("toolResult");
    expect((last.content[0] as { text: string }).text).toContain("LATEST_ERR: HTTP 500 timeout");
    expect(compacted.filter((m) => m.role === "toolResult")).toHaveLength(3);

    const staleResults = compacted.filter(
      (message): message is ToolResultMessage => message.role === "toolResult",
    ).slice(0, 2);
    expect(staleResults.map((message) => message.toolCallId)).toEqual(["tc-1", "tc-2"]);
    for (const [index, result] of staleResults.entries()) {
      const text = result.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("");
      expect(text.length).toBeLessThanOrEqual(budget.staleToolResultChars);
      expect(text).toContain(index === 0 ? "SPAWN_START" : "LIST_START");
      expect(text).toContain("chars omitted");
    }

    // Verify every toolResult stays immediately paired after an assistant owning its toolCallId
    for (let i = 0; i < compacted.length; i++) {
      const m = compacted[i]!;
      if (m.role === "toolResult") {
        let j = i - 1;
        while (j >= 0 && compacted[j]!.role === "toolResult") j--;
        const owner = compacted[j] as AssistantMessage | undefined;
        expect(owner?.role).toBe("assistant");
        const ids = owner!.content
          .filter(
            (
              b,
            ): b is {
              type: "toolCall";
              id: string;
              name: string;
              arguments: Record<string, unknown>;
            } => b.type === "toolCall",
          )
          .map((b) => b.id);
        expect(ids).toContain(m.toolCallId);
      }
    }
  });

  it("caps single giant latest toolResult so even turn 2 stays below budget", () => {
    const tools = [makeTool("read")];
    const systemPrompt = getRcaSystemPrompt({ projectId: "p1", traceId: "trace-1" });
    const budget = resolveInputTokenBudget({
      providerName: "Groq",
      source: ModelSource.BYOK,
    });

    const messages: AgentMessage[] = [
      userMsg("Analyze trace-1"),
      assistantToolCall("tc-big", "read"),
      toolResultMsg("tc-big", "read", `HEAD_${"z".repeat(40_000)}_TAIL`),
    ];

    const compacted = compactMessagesForBudget(messages, { systemPrompt, tools, budget });
    const text = ((compacted[2] as ToolResultMessage).content[0] as { text: string }).text;
    expect(text.length).toBeLessThan(18_000);
    expect(text).toContain("HEAD_");
    expect(text).toContain("_TAIL");
  });

  it("caps a giant latest user follow-up even when it is not the first message", () => {
    const tools = [makeTool("read")];
    const systemPrompt = getRcaSystemPrompt({ projectId: "p1", traceId: "trace-1" });
    const budget = resolveInputTokenBudget({ providerName: "Groq", source: ModelSource.BYOK });
    const messages: AgentMessage[] = [
      userMsg("Analyze trace-1"),
      assistantToolCall("old", "read"),
      toolResultMsg("old", "read", "stale result"),
      userMsg(`Follow up: ${"x".repeat(40_000)}`),
    ];
    const compacted = compactMessagesForBudget(messages, { systemPrompt, tools, budget });
    const total =
      Math.ceil(systemPrompt.length / 2.75) +
      estimateToolSchemaTokens(tools) +
      32 +
      compacted.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    expect(total).toBeLessThanOrEqual(budget.maxInputTokens);
    const latestUser = compacted.filter((message) => message.role === "user").at(-1);
    expect(latestUser?.content).toContain("Follow up:");
  });
});

describe("selectRcaTools", () => {
  it("selects only minimal trace tools unless GitHub is referenced", () => {
    const allTools = [
      makeTool("list_traces", 400),
      makeTool("create_dashboard", 200),
      makeTool("get_finding_by_trace", 200),
      makeTool("get_finding", 200),
      makeTool("download_traces", 200),
      makeTool("bash", 200),
      makeTool("read", 200),
      makeTool("check_github_access", 200),
      makeTool("git_clone", 200),
    ];

    const basic = selectRcaTools(allTools, "Download and analyze this trace.");
    expect(basic.map((t) => t.name)).toEqual([
      "get_finding_by_trace",
      "get_finding",
      "download_traces",
      "bash",
      "read",
    ]);

    const withGh = selectRcaTools(
      allTools,
      "Download and analyze this trace. Check git_source_file and recent commits/PRs.",
    );
    expect(withGh.map((t) => t.name)).toContain("check_github_access");
    expect(withGh.map((t) => t.name)).toContain("git_clone");
    expect(withGh.map((t) => t.name)).not.toContain("list_traces");

    // The worker adds this note when the workspace has GitHub access; source
    // locations only become known after download_traces inspects the trace.
    const sourceBacked = selectRcaTools(
      allTools,
      "Analyze this trace. If spans contain `git_repo`/`git_ref` and `git_source_file`, call `check_github_access` then `git_clone`.",
    );
    expect(sourceBacked.map((t) => t.name)).toContain("check_github_access");
    expect(sourceBacked.map((t) => t.name)).toContain("git_clone");
  });
});

describe("rate limit retry stream wrapper", () => {
  it("recognizes Groq 429 ITPM/OTPM errors even when a billing URL appears in the message", () => {
    const groqErr =
      "429 Rate limit reached for model `qwen/qwen3.8-27b` on input tokens per minute (ITPM): Limit 7000, Used 6417, Requested 2971. Please try again in 20.468s. Need more tokens? Upgrade at https://console.groq.com/settings/billing";
    expect(isTransientRateLimitError(groqErr)).toBe(true);
    expect(parseRateLimitDelayMs(groqErr, 0)).toBe(21_968);
    expect(isTransientRateLimitError("429 insufficient_quota")).toBe(false);
  });

  it("retries transient 429 error before start and streams the recovery turn cleanly", async () => {
    const errMsg = {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "openai",
      model: "qwen/qwen3.8-27b",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "429 Rate limit reached. Please try again in 2.5s.",
      timestamp: 1,
    } as AssistantMessage;

    const okMsg = {
      ...errMsg,
      content: [{ type: "text", text: "Root cause verified" }],
      stopReason: "stop",
      errorMessage: undefined,
    } as AssistantMessage;

    let calls = 0;
    const sleeps: number[] = [];
    const baseStreamFn: StreamFn = () => {
      calls++;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (calls === 1) {
          s.push({ type: "error", reason: "error", error: errMsg });
          s.end(errMsg);
        } else {
          s.push({ type: "start", partial: { ...okMsg, content: [] } });
          s.push({ type: "done", reason: "stop", message: okMsg });
          s.end(okMsg);
        }
      });
      return s as unknown as ReturnType<StreamFn>;
    };

    const wrapped = createRateLimitRetryStreamFn({
      baseStreamFn,
      maxRetries: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const resStream = (await wrapped(
      { id: "qwen/qwen3.8-27b", contextWindow: 200_000 } as unknown as Model<"openai-completions">,
      { messages: [] },
    )) as unknown as AssistantMessageEventStream;
    const events: string[] = [];
    for await (const ev of resStream) {
      events.push(ev.type);
    }
    const final = await resStream.result();

    expect(calls).toBe(2);
    expect(sleeps).toEqual([4_000]);
    expect(events).toEqual(["start", "done"]);
    expect(final.stopReason).toBe("stop");
  });
});
