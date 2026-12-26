import { describe, expect, it, vi } from "vitest";
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { PendingDecisions } from "../pending-decisions.js";
import { NO_REASON_ERROR, runAgentStream, type AgentRunStream } from "../run-stream.js";
import { sanitizeEventErrors } from "../forwarded-errors.js";
import { publicErrorMessage } from "@traceroot/core/public-error";

vi.mock("../self-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../self-trace.js")>()),
  withAgentTrace: async (_meta: unknown, run: () => Promise<unknown>) => ({
    value: await run(),
    trace: "pending",
  }),
}));

const model = {
  id: "claude-sonnet-4-5",
  api: "anthropic-messages",
  provider: "anthropic",
} as never;

const SECRET = "sk-ant-api03-AbCdEf0123456789AbCdEf0123456789";
const FIRST_LINE = "401 invalid x-api-key";
const RAW = `${FIRST_LINE}\nrequest headers: x-api-key: ${SECRET}\n    at fetchAnthropic (anthropic.js:558:15)`;

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function failedMessage(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage,
    stopReason: "error",
    errorMessage,
    content: [],
    timestamp: 1,
  };
}

async function run(agent: Agent, sessionId: string) {
  const frames: Array<{ event?: string; data: string }> = [];
  const stream: AgentRunStream = {
    writeSSE: async (message) => {
      frames.push(message);
    },
    write: async () => undefined,
    onAbort: () => undefined,
  };
  const appendMessage = vi.fn(async (..._args: unknown[]) => ({ id: `${sessionId}-row` }) as never);
  const result = await runAgentStream(stream, {
    agent,
    message: "why did checkout fail?",
    sessionId,
    channelUserId: "u1",
    isByok: false,
    sessionManager: { appendMessage },
    attribution: { turnKind: "chat" },
    decisions: new PendingDecisions(),
    trace: {
      traceId: "a".repeat(32),
      projectId: "p1",
      kind: "chat",
      name: "pi-mono",
      metadata: {},
    },
  });
  const runErrors = appendMessage.mock.calls
    .map((call) => (call[3] as { runError?: string } | undefined)?.runError)
    .filter((runError) => runError !== undefined);
  return { frames, result, runErrors };
}

/** The message_end of the assistant's reply (the prompt's own message_end comes first). */
function assistantEnd(frames: Array<{ event?: string; data: string }>) {
  const ends = frames
    .filter((f) => f.event === "message_end")
    .map(
      (f) =>
        JSON.parse(f.data) as {
          message: { role: string; errorMessage?: string; content?: unknown };
        },
    );
  return ends.find((e) => e.message.role === "assistant")!;
}

describe("runAgentStream forwards no raw model error text", () => {
  it("keeps the second line and the secret out of every forwarded frame", async () => {
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "error", reason: "error", error: failedMessage(RAW) });
        return s;
      },
    });

    const { frames, result, runErrors } = await run(agent, "fwd-model-error");

    // The failed message travels on these events; each one must be clean.
    const types = frames.map((f) => f.event);
    expect(types).toEqual(expect.arrayContaining(["message_end", "turn_end", "agent_end"]));
    for (const frame of frames) {
      expect(frame.data, `frame ${frame.event}`).not.toContain("request headers");
      expect(frame.data, `frame ${frame.event}`).not.toContain(SECRET);
      expect(frame.data, `frame ${frame.event}`).not.toContain("fetchAnthropic");
    }
    // The public text is still there, on the same events as before.
    const turnEnd = JSON.parse(frames.find((f) => f.event === "turn_end")!.data);
    expect(turnEnd.message.errorMessage).toBe(FIRST_LINE);
    const agentEnd = JSON.parse(frames.find((f) => f.event === "agent_end")!.data);
    expect(agentEnd.messages.at(-1).errorMessage).toBe(FIRST_LINE);

    // What the chat shows, what a reload shows and the run's result agree.
    expect(runErrors).toEqual([FIRST_LINE]);
    expect(result.error).toBe(FIRST_LINE);

    // The agent's own state is not touched: pi-agent-core keeps the raw text.
    const kept = agent.state.messages.at(-1) as AssistantMessage;
    expect(kept.errorMessage).toBe(RAW);
  });

  it("leaves the frames of a run without a model error as they were", async () => {
    const ok = failedMessage("");
    const done: AssistantMessage = {
      ...ok,
      stopReason: "stop",
      errorMessage: undefined,
      content: [{ type: "text", text: "all good" }],
    };
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "done", reason: "stop", message: done });
        return s;
      },
    });

    const { frames, runErrors } = await run(agent, "fwd-ok");

    expect(frames.map((f) => f.event).at(-1)).toBe("done");
    expect(runErrors).toEqual([]);
    const end = assistantEnd(frames);
    expect(end.message.content).toEqual([{ type: "text", text: "all good" }]);
    expect(end.message).not.toHaveProperty("errorMessage");
  });
});

describe("sanitizeEventErrors", () => {
  const failed = failedMessage(RAW);
  const publicFailed = { ...failed, errorMessage: FIRST_LINE };

  it.each([
    ["message_start", { type: "message_start", message: failed }],
    ["message_end", { type: "message_end", message: failed }],
    ["turn_end", { type: "turn_end", message: failed, toolResults: [] }],
  ] as Array<[string, AgentEvent]>)("cleans the message on %s", (_name, event) => {
    const out = sanitizeEventErrors(event) as { message: AssistantMessage };
    expect(out.message).toEqual(publicFailed);
    // A copy: the input still holds the raw text.
    expect((event as { message: AssistantMessage }).message.errorMessage).toBe(RAW);
  });

  it("cleans every message on agent_end", () => {
    const user = { role: "user", content: "hi", timestamp: 0 };
    const event = { type: "agent_end", messages: [user, failed] } as AgentEvent;
    const out = sanitizeEventErrors(event) as { messages: unknown[] };
    expect(out.messages).toEqual([user, publicFailed]);
    expect(out.messages[0]).toBe(user);
    expect((event as { messages: AssistantMessage[] }).messages[1].errorMessage).toBe(RAW);
  });

  it("cleans a message carried by a streamed assistant event", () => {
    for (const key of ["partial", "message", "error"] as const) {
      const event = {
        type: "message_update",
        message: failed,
        assistantMessageEvent: { type: "error", reason: "error", [key]: failed },
      } as unknown as AgentEvent;
      const out = JSON.stringify(sanitizeEventErrors(event));
      expect(out).not.toContain("request headers");
      expect(out).not.toContain(SECRET);
    }
  });

  it("returns the same event when there is nothing to clean", () => {
    const ok = { ...failed, stopReason: "stop", errorMessage: undefined } as AssistantMessage;
    const abortedNoText = {
      ...failed,
      stopReason: "aborted",
      errorMessage: "",
    } as AssistantMessage;
    const events = [
      { type: "agent_start" },
      { type: "message_end", message: ok },
      { type: "message_end", message: abortedNoText },
      { type: "message_end", message: { role: "user", content: "hi", timestamp: 0 } },
      { type: "agent_end", messages: [ok] },
      { type: "tool_execution_end", toolCallId: "t", toolName: "x", result: {}, isError: false },
    ] as AgentEvent[];
    for (const event of events) expect(sanitizeEventErrors(event)).toBe(event);
  });

  it("cleans an aborted message's error text the same way", () => {
    // pi-agent-core also sets errorMessage on an aborted run's message.
    const aborted = { ...failed, stopReason: "aborted" } as AssistantMessage;
    const events = [
      { type: "message_start", message: aborted },
      { type: "message_end", message: aborted },
      { type: "turn_end", message: aborted, toolResults: [] },
      { type: "agent_end", messages: [aborted] },
    ] as AgentEvent[];
    for (const event of events) {
      const out = JSON.stringify(sanitizeEventErrors(event));
      expect(out).not.toContain("request headers");
      expect(out).toContain(FIRST_LINE);
    }
  });

  it("explains a reply the provider ended with no error text, or with pi-ai's text for none", () => {
    for (const errorMessage of ["", undefined, "An unknown error occurred"]) {
      const event = {
        type: "message_end",
        message: { ...failed, errorMessage },
      } as AgentEvent;
      const out = sanitizeEventErrors(event) as { message: AssistantMessage };
      expect(out.message.errorMessage).toBe(NO_REASON_ERROR);
    }
  });

  it("gives a failure inside the run loop with an empty or missing error text the fallback", () => {
    for (const errorMessage of ["", undefined]) {
      const event = {
        type: "agent_end",
        messages: [{ ...failed, errorMessage }],
      } as AgentEvent;
      const out = sanitizeEventErrors(event, { explainNoReason: false }) as {
        messages: AssistantMessage[];
      };
      expect(out.messages[0].errorMessage).toBe("unknown error");
    }
  });
});

describe("runAgentStream with an aborted message or an empty error text", () => {
  it("keeps raw text off the frames of an aborted message", async () => {
    const aborted = { ...failedMessage(RAW), stopReason: "aborted" as const };
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "error", reason: "aborted", error: aborted });
        return s;
      },
    });

    const { frames } = await run(agent, "fwd-aborted");

    for (const frame of frames) {
      expect(frame.data, `frame ${frame.event}`).not.toContain("request headers");
      expect(frame.data, `frame ${frame.event}`).not.toContain(SECRET);
    }
  });

  it("keeps raw text off agent_end when the run is aborted and then throws", async () => {
    const agent: Agent = new Agent({
      initialState: { model },
      getApiKey: async () => {
        agent.abort();
        throw new Error(RAW);
      },
      streamFn: () => {
        throw new Error("never reached");
      },
    });

    const { frames } = await run(agent, "fwd-abort-throw");

    expect(frames.some((f) => f.event === "agent_end")).toBe(true);
    for (const frame of frames) {
      expect(frame.data, `frame ${frame.event}`).not.toContain("request headers");
      expect(frame.data, `frame ${frame.event}`).not.toContain(SECRET);
    }
  });

  it("shows, stores and returns one text for a reply the provider ended without a reason", async () => {
    for (const errorMessage of ["", undefined, "An unknown error occurred"]) {
      const agent = new Agent({
        initialState: { model },
        streamFn: () => {
          const s = createAssistantMessageEventStream();
          s.push({
            type: "error",
            reason: "error",
            error: { ...failedMessage(""), errorMessage },
          });
          return s;
        },
      });

      const { frames, result, runErrors } = await run(agent, "fwd-no-reason");

      // Every frame that carries the reply, not only message_end.
      const carried = frames.flatMap((f) => {
        const data = JSON.parse(f.data) as { message?: unknown; messages?: unknown };
        const messages = [data.message, ...(Array.isArray(data.messages) ? data.messages : [])];
        return messages
          .filter((m) => (m as { role?: string } | null)?.role === "assistant")
          .map((m) => [f.event, (m as AssistantMessage).errorMessage]);
      });
      expect(carried).toEqual([
        ["message_start", NO_REASON_ERROR],
        ["message_end", NO_REASON_ERROR],
        ["turn_end", NO_REASON_ERROR],
        ["agent_end", NO_REASON_ERROR],
      ]);
      expect(runErrors).toEqual([NO_REASON_ERROR]);
      expect(result.error).toBe(NO_REASON_ERROR);
    }
  });

  it("shows, stores and returns one text for a loop failure with an empty error text", async () => {
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        throw new Error("");
      },
    });

    const { frames, result, runErrors } = await run(agent, "fwd-empty-loop");

    const errorFrames = frames
      .filter((f) => f.event === "error")
      .map((f) => (JSON.parse(f.data) as { message: string }).message);
    const agentEnd = JSON.parse(frames.find((f) => f.event === "agent_end")!.data);
    expect(errorFrames).toEqual(["unknown error"]);
    expect(agentEnd.messages.at(-1).errorMessage).toBe("unknown error");
    expect(runErrors).toEqual(["unknown error"]);
    expect(result.error).toBe("unknown error");
  });
});

describe("runAgentStream with a failure message that opens with a blank line", () => {
  const LEADING = "\nRetry failed: upstream 429\n    at retry (client.js:9:9)";

  it("shows, stores and returns one non-empty text for a failed model call", async () => {
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const s = createAssistantMessageEventStream();
        s.push({ type: "error", reason: "error", error: failedMessage(LEADING) });
        return s;
      },
    });

    const { frames, result, runErrors } = await run(agent, "blank-first-model");

    const end = assistantEnd(frames);
    expect(end.message.errorMessage).toBe("Retry failed: upstream 429");
    expect(runErrors).toEqual(["Retry failed: upstream 429"]);
    expect(result.error).toBe("Retry failed: upstream 429");
  });

  it("shows, stores and returns one non-empty text for a failure inside the run loop", async () => {
    const agent = new Agent({
      initialState: { model },
      streamFn: () => {
        throw new Error(LEADING);
      },
    });

    const { frames, result, runErrors } = await run(agent, "blank-first-loop");

    const errorFrames = frames
      .filter((f) => f.event === "error")
      .map((f) => (JSON.parse(f.data) as { message: string }).message);
    expect(errorFrames).toEqual(["Retry failed: upstream 429"]);
    expect(runErrors).toEqual(["Retry failed: upstream 429"]);
    expect(result.error).toBe("Retry failed: upstream 429");
  });

  it("uses the same fallback text everywhere for a message with no text at all", async () => {
    for (const kind of ["model", "loop"] as const) {
      const agent = new Agent({
        initialState: { model },
        streamFn: () => {
          if (kind === "loop") throw new Error("\n  \n");
          const s = createAssistantMessageEventStream();
          s.push({ type: "error", reason: "error", error: failedMessage("\n  \n") });
          return s;
        },
      });

      const { frames, result, runErrors } = await run(agent, `blank-all-${kind}`);

      const shown =
        kind === "model"
          ? assistantEnd(frames).message.errorMessage
          : JSON.parse(frames.find((f) => f.event === "error")!.data).message;
      expect(shown).toBe("unknown error");
      expect(runErrors).toEqual(["unknown error"]);
      expect(result.error).toBe("unknown error");
    }
  });
});

describe("runAgentStream shows, stores and returns the same text for any raw error text", () => {
  const LATER = "later-line-marker";
  const raws: Record<string, string> = {
    multiLine: `first line\n${LATER}\n    at x (y.js:1:1)`,
    leadingNewline: `\nRetry failed: upstream 429\n${LATER}`,
    blankOnly: "\n\n  \n",
    whitespaceLines: `  \n \t \nreal text\n${LATER}`,
    crlf: `first line\r\n${LATER}`,
    leadingCrlf: `\r\nfirst line\r\n${LATER}`,
    longFirstLine: `${"x".repeat(5000)}\n${LATER}`,
    emojiAtCap: `${"😀".repeat(300)}\n${LATER}`,
    jsonBody: JSON.stringify({ error: "upstream", apiToken: "review-dummy-secret" }),
    prettyJson: `{\n  "error": "${LATER}"\n}`,
    empty: "",
    loneCr: `first line\r${LATER}`,
    lineSeparator: `first line\u2028${LATER}`,
  };

  for (const [name, raw] of Object.entries(raws)) {
    for (const mode of ["model", "loop", "abortedModel"] as const) {
      it(`${name} (${mode})`, async () => {
        const agent = new Agent({
          initialState: { model },
          streamFn: () => {
            if (mode === "loop") throw new Error(raw);
            const s = createAssistantMessageEventStream();
            const failed = failedMessage(raw);
            if (mode === "abortedModel") {
              s.push({
                type: "error",
                reason: "aborted",
                error: { ...failed, stopReason: "aborted" },
              });
            } else {
              s.push({ type: "error", reason: "error", error: failed });
            }
            return s;
          },
        });
        // A reply the provider ended with no text gets the no-reason text; a
        // failure inside the run loop is not a reply and keeps the fallback.
        const expected =
          mode === "model" && raw === "" ? NO_REASON_ERROR : publicErrorMessage(new Error(raw));

        const { frames, result, runErrors } = await run(agent, `matrix-${name}-${mode}`);

        // Nothing past the public line, and no key, reaches the browser.
        for (const frame of frames) {
          expect(frame.data, `frame ${frame.event}`).not.toContain(LATER);
          expect(frame.data, `frame ${frame.event}`).not.toContain("review-dummy-secret");
        }
        if (mode === "abortedModel") {
          // Not a run error: nothing stored or returned, and the frames carry the public text.
          expect(runErrors).toEqual([]);
          expect(result.error).toBeNull();
          return;
        }
        const live =
          mode === "model"
            ? assistantEnd(frames).message.errorMessage
            : (
                JSON.parse(frames.find((f) => f.event === "error")!.data) as {
                  message: string;
                }
              ).message;
        expect(live).toBe(expected);
        expect(expected).not.toBe("");
        expect(runErrors).toEqual([expected]);
        expect(result.error).toBe(expected);
      });
    }
  }
});
