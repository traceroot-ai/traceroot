// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";
import { useAIStream } from "./use-ai-stream";
import type { AIMessage } from "../types";

/**
 * Controllable SSE response: emit() pushes one `data:` line, close() ends the
 * stream. enqueue after cancellation throws inside the helper and is
 * swallowed — the assertion that matters is what landed in the hook state.
 */
function createSSE() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, { status: 200 }),
    emit(event: Record<string, unknown>) {
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
      } catch {
        // stream already cancelled — fine, tests assert on hook state
      }
    },
    /** Push a NAMED SSE event (`event: name` + `data:`), like the agent's final trace event. */
    emitNamed(name: string, data: Record<string, unknown>) {
      try {
        controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
      } catch {
        // stream already cancelled
      }
    },
    /** Push raw wire text, for malformed or partial SSE frames. */
    emitRaw(text: string) {
      try {
        controller.enqueue(encoder.encode(text));
      } catch {
        // stream already cancelled
      }
    },
    close() {
      try {
        controller.close();
      } catch {
        // already cancelled
      }
    },
    /** Break the connection: the reader rejects instead of reaching EOF. */
    fail(error: Error) {
      try {
        controller.error(error);
      } catch {
        // already cancelled
      }
    },
  };
}

const textDelta = (delta: string) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta },
});

const historyMsg = (id: string, content: string): AIMessage => ({
  id,
  role: "user",
  content,
  timestamp: "2026-01-01T00:00:00Z",
});

describe("useAIStream per-session isolation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const send = (result: { current: ReturnType<typeof useAIStream> }, sessionId: string) =>
    act(() => {
      void result.current.sendMessage({
        sessionId,
        message: `hi ${sessionId}`,
        projectId: "p1",
      });
    });

  it("routes stream deltas to the session that started the run, not the visible one", async () => {
    const sseA = createSSE();
    fetchMock.mockResolvedValueOnce(sseA.response);
    const { result } = renderHook(() => useAIStream());

    await send(result, "A");
    await waitFor(() => expect(result.current.messagesBySession["A"]).toHaveLength(1));

    // user "switches" to session B: its history is loaded into B's bucket
    act(() => {
      result.current.setSessionMessages(
        "B",
        [historyMsg("b1", "old B message")],
        result.current.sessionWriteEpoch("B"),
      );
    });

    sseA.emit(textDelta("Hello"));
    sseA.emit(textDelta(" world"));

    await waitFor(() => {
      const a = result.current.messagesBySession["A"];
      expect(a?.some((m) => m.role === "assistant" && m.content === "Hello world")).toBe(true);
    });

    // B's bucket is untouched by A's stream
    expect(result.current.messagesBySession["B"]).toHaveLength(1);
    expect(result.current.messagesBySession["B"]![0].content).toBe("old B message");
  });

  it("keeps session A streaming when a send starts in session B", async () => {
    const sseA = createSSE();
    const sseB = createSSE();
    fetchMock.mockResolvedValueOnce(sseA.response).mockResolvedValueOnce(sseB.response);
    const { result } = renderHook(() => useAIStream());

    await send(result, "A");
    await send(result, "B");
    await waitFor(() => {
      expect(result.current.streamingSessions["A"]).toBe(true);
      expect(result.current.streamingSessions["B"]).toBe(true);
    });

    sseA.emit(textDelta("from A"));
    sseB.emit(textDelta("from B"));

    await waitFor(() => {
      expect(result.current.messagesBySession["A"]?.some((m) => m.content === "from A")).toBe(true);
      expect(result.current.messagesBySession["B"]?.some((m) => m.content === "from B")).toBe(true);
    });

    sseA.close();
    await waitFor(() => expect(result.current.streamingSessions["A"]).toBeFalsy());
    expect(result.current.streamingSessions["B"]).toBe(true);
  });

  it("cancels the prior run when a new send starts in the same session", async () => {
    const sse1 = createSSE();
    const sse2 = createSSE();
    fetchMock.mockResolvedValueOnce(sse1.response).mockResolvedValueOnce(sse2.response);
    const { result } = renderHook(() => useAIStream());

    await send(result, "A");
    sse1.emit(textDelta("one"));
    await waitFor(() =>
      expect(result.current.messagesBySession["A"]?.some((m) => m.content === "one")).toBe(true),
    );

    await send(result, "A");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // late chunks from the superseded run must not land anywhere
    sse1.emit(textDelta("LEAK"));
    sse2.emit(textDelta("two"));
    await waitFor(() =>
      expect(result.current.messagesBySession["A"]?.some((m) => m.content === "two")).toBe(true),
    );
    expect(result.current.messagesBySession["A"]?.some((m) => m.content.includes("LEAK"))).toBe(
      false,
    );
    // the superseded run's bubble is frozen, not left streaming forever
    expect(
      result.current.messagesBySession["A"]?.filter((m) => m.isStreaming).length,
    ).toBeLessThanOrEqual(1);
  });

  it("abortSession stops only that session's stream", async () => {
    const sseA = createSSE();
    const sseB = createSSE();
    fetchMock.mockResolvedValueOnce(sseA.response).mockResolvedValueOnce(sseB.response);
    const { result } = renderHook(() => useAIStream());

    await send(result, "A");
    await send(result, "B");
    await waitFor(() => {
      expect(result.current.streamingSessions["A"]).toBe(true);
      expect(result.current.streamingSessions["B"]).toBe(true);
    });

    act(() => {
      result.current.abortSession("A");
    });
    await waitFor(() => expect(result.current.streamingSessions["A"]).toBeFalsy());
    expect(result.current.streamingSessions["B"]).toBe(true);

    // aborted stream's late chunks are dropped; B still receives
    sseA.emit(textDelta("ghost"));
    sseB.emit(textDelta("alive"));
    await waitFor(() =>
      expect(result.current.messagesBySession["B"]?.some((m) => m.content === "alive")).toBe(true),
    );
    expect(
      result.current.messagesBySession["A"]?.some((m) => m.content.includes("ghost")),
    ).toBeFalsy();
    // no bubble left permanently streaming in the aborted session
    expect(result.current.messagesBySession["A"]?.some((m) => m.isStreaming)).toBeFalsy();
  });

  it("abortAll stops every stream and clearAll drops every bucket", async () => {
    const sseA = createSSE();
    const sseB = createSSE();
    fetchMock.mockResolvedValueOnce(sseA.response).mockResolvedValueOnce(sseB.response);
    const { result } = renderHook(() => useAIStream());

    await send(result, "A");
    await send(result, "B");
    await waitFor(() => {
      expect(result.current.streamingSessions["A"]).toBe(true);
      expect(result.current.streamingSessions["B"]).toBe(true);
    });

    act(() => {
      result.current.abortAll();
      result.current.clearAll();
    });

    await waitFor(() => {
      expect(result.current.streamingSessions).toEqual({});
      expect(result.current.messagesBySession).toEqual({});
    });
  });

  it("a delta queued before abort never lands, even when React evaluates it after", async () => {
    // The read loop schedules its state update when the chunk arrives; React
    // evaluates the updater later. Abort in between: the updater must find
    // the run stopped and leave the (frozen) bucket alone. Only microtasks
    // are yielded here so the update is queued but not yet flushed.
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    await send(result, "A");

    sse.emit(textDelta("late"));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    act(() => {
      result.current.abortSession("A");
    });

    const bucket = result.current.messagesBySession["A"] ?? [];
    expect(bucket.some((m) => m.content.includes("late"))).toBe(false);
    expect(bucket.some((m) => m.isStreaming)).toBe(false);
    expect(result.current.isSessionStreaming("A")).toBe(false);
  });

  it("clearAll also voids a history load for a session that had no bucket yet", () => {
    // Closing the panel clears every bucket; a load still in flight for a
    // session nothing had written to must not bring a transcript back.
    const { result } = renderHook(() => useAIStream());
    const beforeClear = result.current.sessionWriteEpoch("never-written");
    act(() => {
      result.current.clearAll();
    });
    act(() => {
      result.current.setSessionMessages("never-written", [historyMsg("h1", "old")], beforeClear);
    });
    expect(result.current.messagesBySession["never-written"]).toBeUndefined();

    // A load that began after the clear is current.
    const afterClear = result.current.sessionWriteEpoch("never-written");
    act(() => {
      result.current.setSessionMessages("never-written", [historyMsg("h1", "old")], afterClear);
    });
    expect(result.current.messagesBySession["never-written"]?.map((m) => m.content)).toEqual([
      "old",
    ]);
  });

  it("a history load that began before a send cannot overwrite the finished transcript", async () => {
    // The run is over, so no run owns the session — but the load is older
    // than the send, and the transcript it would restore predates it.
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const beforeSend = result.current.sessionWriteEpoch("A");
    fetchMock.mockResolvedValueOnce(sse.response);
    let done!: Promise<void>;
    act(() => {
      done = result.current.sendMessage({ sessionId: "A", message: "hi A", projectId: "p1" });
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    sse.emit(textDelta("answer"));
    sse.close();
    await act(async () => {
      await done;
    });
    expect(result.current.isSessionStreaming("A")).toBe(false);

    act(() => {
      result.current.setSessionMessages("A", [historyMsg("h1", "old history")], beforeSend);
    });
    expect(result.current.messagesBySession["A"]?.some((m) => m.content === "answer")).toBe(true);
    expect(result.current.messagesBySession["A"]?.some((m) => m.content === "old history")).toBe(
      false,
    );

    // A load that began after the send is current and may replace the bucket.
    const afterSend = result.current.sessionWriteEpoch("A");
    act(() => {
      result.current.setSessionMessages("A", [historyMsg("h1", "old history")], afterSend);
    });
    expect(result.current.messagesBySession["A"]?.map((m) => m.content)).toEqual(["old history"]);
  });

  it("unmounting marks every run stopped, so a late event cannot reach the callback", async () => {
    const sse = createSSE();
    const onToolResult = vi.fn();
    const { result, unmount } = renderHook(() => useAIStream({ onToolResult }));
    fetchMock.mockResolvedValueOnce(sse.response);
    let done!: Promise<void>;
    act(() => {
      done = result.current.sendMessage({ sessionId: "A", message: "hi A", projectId: "p1" });
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // The event is already buffered when the host unmounts; the read loop
    // still gets to it, and must find the run stopped.
    sse.emit(toolEndEvent);
    unmount();
    sse.close();
    await act(async () => {
      await done;
    });

    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("setSessionMessages leaves a live run's bucket alone until the run ends", async () => {
    // A history fetch resolving after a send started must not erase the
    // user's turn and the partial answer the run has already put there.
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    await send(result, "A");
    sse.emit(textDelta("partial"));
    await waitFor(() =>
      expect(result.current.messagesBySession["A"]?.some((m) => m.content === "partial")).toBe(
        true,
      ),
    );

    act(() => {
      result.current.setSessionMessages(
        "A",
        [historyMsg("h1", "old history")],
        result.current.sessionWriteEpoch("A"),
      );
    });
    expect(result.current.messagesBySession["A"]?.some((m) => m.content === "partial")).toBe(true);
    expect(result.current.messagesBySession["A"]?.some((m) => m.content === "old history")).toBe(
      false,
    );

    // Once the run is over, history may replace the bucket again.
    act(() => {
      result.current.abortSession("A");
    });
    act(() => {
      result.current.setSessionMessages(
        "A",
        [historyMsg("h1", "old history")],
        result.current.sessionWriteEpoch("A"),
      );
    });
    expect(result.current.messagesBySession["A"]?.map((m) => m.content)).toEqual(["old history"]);
  });

  it("setSessionMessages replaces the bucket of a non-streaming session", () => {
    const { result } = renderHook(() => useAIStream());
    act(() => {
      result.current.setSessionMessages(
        "C",
        [historyMsg("c1", "one"), historyMsg("c2", "two")],
        result.current.sessionWriteEpoch("C"),
      );
    });
    expect(result.current.messagesBySession["C"]).toHaveLength(2);
    act(() => {
      result.current.setSessionMessages(
        "C",
        [historyMsg("c3", "three")],
        result.current.sessionWriteEpoch("C"),
      );
    });
    expect(result.current.messagesBySession["C"]).toHaveLength(1);
    expect(result.current.messagesBySession["C"]![0].content).toBe("three");
  });
});

describe("final trace event annotation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("annotates the live assistant message with traceId/traceStatus so Open span appears without a reload", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    act(() => {
      void result.current.sendMessage({ sessionId: "T", message: "hi", projectId: "p1" });
    });

    sse.emit(textDelta("answer"));
    sse.emitNamed("trace", { status: "available", traceId: "abc123" });
    sse.close();

    await waitFor(() => {
      const msgs = result.current.messagesBySession["T"];
      const assistant = msgs?.find((m) => m.role === "assistant");
      expect(assistant?.traceId).toBe("abc123");
      expect(assistant?.traceStatus).toBe("available");
    });
  });

  it("leaves the message unannotated when tracing was disabled for the run", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    act(() => {
      void result.current.sendMessage({ sessionId: "T2", message: "hi", projectId: "p1" });
    });

    sse.emit(textDelta("answer"));
    sse.emitNamed("trace", { status: "disabled", traceId: "abc123" });
    sse.close();

    // Wait for the stream to END, not just for the text delta: the trace event
    // is a separately enqueued chunk, so asserting after the delta alone would
    // pass whether or not the disabled event was consumed. streamingSessions
    // only goes falsy in the hook's finally, after the read loop has drained.
    await waitFor(() => {
      expect(result.current.streamingSessions["T2"]).toBeFalsy();
    });
    const assistant = result.current.messagesBySession["T2"]!.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("answer");
    expect(assistant?.traceId).toBeUndefined();
  });

  it("scopes an event name to its own frame: a dataless or non-JSON named event never swallows the next data line", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    act(() => {
      void result.current.sendMessage({ sessionId: "T3", message: "hi", projectId: "p1" });
    });

    // A named event with no data line, closed by the blank line. With the
    // name left set, the delta that follows was read as the trace payload
    // and dropped.
    sse.emitRaw("event: trace\n\n");
    sse.emit(textDelta("first"));
    // A named event whose data is not JSON (the agent's `event: error` can
    // carry a raw string): the parse failure must still consume the name.
    sse.emitRaw("event: trace\ndata: not json\n\n");
    sse.emit(textDelta(" second"));
    sse.close();

    await waitFor(() => {
      expect(result.current.streamingSessions["T3"]).toBeFalsy();
    });
    const assistant = result.current.messagesBySession["T3"]!.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("first second");
    expect(assistant?.traceId).toBeUndefined();
  });
});

describe("the turn's usage frame", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // The streamed cost defaults to 0, as for a model with a long-context tier.
  const usage = (input: number, output: number, cost = 0) => ({
    input,
    output,
    totalTokens: input + output,
    cost: { total: cost },
  });
  const callEnd = (input: number, output: number, totalTokens: number, cost = 0) => ({
    type: "message_end",
    message: { usage: { ...usage(input, output, cost), totalTokens } },
  });

  const runTurnMessages = async (emit: (sse: ReturnType<typeof createSSE>) => void) => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    act(() => {
      void result.current.sendMessage({ sessionId: "U", message: "hi", projectId: "p1" });
    });
    emit(sse);
    sse.close();
    await waitFor(() => expect(result.current.streamingSessions["U"]).toBeUndefined());
    return result.current.messagesBySession["U"]!;
  };
  const runTurn = async (emit: (sse: ReturnType<typeof createSSE>) => void) =>
    (await runTurnMessages(emit)).filter((m) => m.role === "assistant");

  // A turn whose only output is a tool call: no text or thinking bubble opens.
  const toolOnly = (sse: ReturnType<typeof createSSE>) => {
    sse.emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "search", args: {} });
    sse.emit({ type: "tool_execution_end", toolCallId: "tc1", result: {}, isError: false });
    sse.emit(callEnd(50, 5, 55));
  };
  const toolOnlyUsage = { inputTokens: 50, outputTokens: 5, cost: 0.01, totalTokens: 55 };

  it("opens the empty bubble a reload shows for a tool-only turn's usage line and trace link", async () => {
    const messages = await runTurnMessages((sse) => {
      toolOnly(sse);
      sse.emitNamed("trace", { status: "available", traceId: "tr-1" });
      sse.emitNamed("usage", toolOnlyUsage);
      sse.emitNamed("done", {});
    });
    // One bubble for both events, after the tool step, as the reloaded usage row.
    expect(messages.map((m) => m.role)).toEqual(["user", "tool_step", "assistant"]);
    expect(messages[2]).toMatchObject({
      content: "",
      isStreaming: false,
      inputTokens: 50,
      outputTokens: 5,
      totalTokens: 55,
      costUsd: 0.01,
      traceId: "tr-1",
      traceStatus: "available",
    });
  });

  it("opens that bubble for an untraced tool-only turn too", async () => {
    const messages = await runTurnMessages((sse) => {
      toolOnly(sse);
      sse.emitNamed("usage", toolOnlyUsage);
      sse.emitNamed("done", {});
    });
    expect(messages.map((m) => m.role)).toEqual(["user", "tool_step", "assistant"]);
    expect(messages[2]).toMatchObject({ content: "", inputTokens: 50, costUsd: 0.01 });
    expect(messages[2].traceId).toBeUndefined();
  });

  it("never puts a tool-only turn's footer on the previous turn's bubble", async () => {
    const first = createSSE();
    const second = createSSE();
    fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
    const { result } = renderHook(() => useAIStream());
    const send = (message: string) =>
      act(() => {
        void result.current.sendMessage({ sessionId: "U", message, projectId: "p1" });
      });

    send("one");
    first.emit(textDelta("first answer"));
    first.emit(callEnd(10, 2, 12));
    first.emitNamed("usage", { inputTokens: 10, outputTokens: 2, cost: 0.001, totalTokens: 12 });
    first.close();
    await waitFor(() => expect(result.current.streamingSessions["U"]).toBeUndefined());

    send("two");
    toolOnly(second);
    second.emitNamed("usage", toolOnlyUsage);
    second.close();
    await waitFor(() =>
      expect(result.current.messagesBySession["U"]!.map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "user",
        "tool_step",
        "assistant",
      ]),
    );
    const [firstReply, secondReply] = result.current.messagesBySession["U"]!.filter(
      (m) => m.role === "assistant",
    );
    expect(firstReply).toMatchObject({ content: "first answer", inputTokens: 10, costUsd: 0.001 });
    expect(secondReply).toMatchObject({ content: "", inputTokens: 50, costUsd: 0.01 });
  });

  it("shows the priced cost on the reply when the stream reported 0", async () => {
    const [reply] = await runTurn((sse) => {
      sse.emit(textDelta("answer"));
      sse.emit(callEnd(1_200, 80, 1_280));
      sse.emitNamed("usage", {
        inputTokens: 1_200,
        outputTokens: 80,
        cost: 0.0123,
        totalTokens: 1_280,
      });
      sse.emitNamed("done", {});
    });
    expect(reply).toMatchObject({
      inputTokens: 1_200,
      outputTokens: 80,
      totalTokens: 1_280,
      costUsd: 0.0123,
    });
  });

  it("shows a multi-call turn's usage once, on its last bubble, as a reload does", async () => {
    const replies = await runTurn((sse) => {
      sse.emit(textDelta("looking"));
      sse.emit(callEnd(1_000, 50, 1_050, 0.004));
      sse.emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "search", args: {} });
      sse.emit({ type: "tool_execution_end", toolCallId: "tc1", result: {}, isError: false });
      sse.emit(textDelta("found it"));
      sse.emit(callEnd(1_100, 70, 2_220, 0.005));
      sse.emitNamed("usage", {
        inputTokens: 2_100,
        outputTokens: 120,
        cost: 0.009,
        totalTokens: 2_220,
      });
    });
    expect(replies.map((m) => m.content)).toEqual(["looking", "found it"]);
    expect(replies[1]).toMatchObject({ inputTokens: 2_100, outputTokens: 120, costUsd: 0.009 });
    // The first call's numbers are inside the turn's; keeping them would count it twice.
    expect(replies[0].inputTokens).toBeUndefined();
    expect(replies[0].costUsd).toBeUndefined();
  });

  it("shows no usage line for a call that failed before producing anything, as a reload", async () => {
    // The stored row of such a turn carries no usage, so the agent sends no usage event.
    const [reply] = await runTurn((sse) => {
      sse.emit({
        type: "message_end",
        message: { stopReason: "error", errorMessage: "invalid api key", usage: usage(0, 0) },
      });
      sse.emitNamed("done", {});
    });
    expect(reply.content).toBe("Error: invalid api key");
    expect(reply.inputTokens).toBeUndefined();
  });

  it("puts a failed call's turn usage on the error bubble", async () => {
    const [reply] = await runTurn((sse) => {
      sse.emit(textDelta("partial"));
      sse.emit({
        type: "message_end",
        message: { stopReason: "error", errorMessage: "overloaded", usage: usage(500, 20) },
      });
      sse.emitNamed("usage", { inputTokens: 500, outputTokens: 20, cost: 0.0012 });
      sse.emitNamed("done", {});
    });
    expect(reply.content).toBe("partial\n\nError: overloaded");
    expect(reply).toMatchObject({ inputTokens: 500, outputTokens: 20, costUsd: 0.0012 });
  });

  it("after a tool, puts a failed turn's usage and trace on the error bubble, not the earlier one", async () => {
    const replies = await runTurn((sse) => {
      sse.emit(textDelta("looking"));
      sse.emit(callEnd(1_000, 30, 1_030));
      sse.emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "search", args: {} });
      sse.emit({ type: "tool_execution_end", toolCallId: "tc1", result: {}, isError: false });
      sse.emit({
        type: "message_end",
        message: { stopReason: "error", errorMessage: "overloaded", usage: usage(1_100, 20) },
      });
      sse.emitNamed("trace", { status: "available", traceId: "t-err" });
      sse.emitNamed("usage", { inputTokens: 2_100, outputTokens: 50, cost: 0.002 });
    });
    expect(replies.map((m) => m.content)).toEqual(["looking", "Error: overloaded"]);
    expect(replies[1]).toMatchObject({ costUsd: 0.002, inputTokens: 2_100, traceId: "t-err" });
    expect(replies[0].costUsd).toBeUndefined();
    expect(replies[0].traceId).toBeUndefined();
  });

  it("leaves the reply's numbers alone when no usage frame arrives", async () => {
    const [reply] = await runTurn((sse) => {
      sse.emit(textDelta("answer"));
      sse.emit({
        type: "message_end",
        message: { usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.0007 } } },
      });
    });
    expect(reply).toMatchObject({ inputTokens: 10, outputTokens: 5, costUsd: 0.0007 });
  });
});

const toolEndEvent = {
  type: "tool_execution_end",
  toolCallId: "tc1",
  toolName: "create_dashboard",
  result: {
    content: [{ type: "text", text: 'Created dashboard "Spend" (id db1)' }],
    details: { kind: "resource_created", resourceType: "dashboard", resourceId: "db1" },
  },
  isError: false,
};

const sendParams = { sessionId: "s1", message: "make a dashboard", projectId: "p1" };

describe("useAIStream live tool-result callback", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** Start a run in s1 against `sse` without awaiting it; returns its promise. */
  const startSend = (
    result: { current: ReturnType<typeof useAIStream> },
    sse: ReturnType<typeof createSSE>,
  ) => {
    fetchMock.mockResolvedValueOnce(sse.response);
    let send!: Promise<void>;
    act(() => {
      send = result.current.sendMessage(sendParams);
    });
    return send;
  };

  it("reports each live tool result to the callback", async () => {
    const sse = createSSE();
    const onToolResult = vi.fn();
    const { result } = renderHook(() => useAIStream({ onToolResult }));
    const send = startSend(result, sse);

    sse.emit(toolEndEvent);
    sse.close();
    await act(() => send);

    expect(onToolResult).toHaveBeenCalledExactlyOnceWith({ result: toolEndEvent.result });
  });

  it("still records the tool step when no callback is given", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "create_dashboard" });
    sse.emit(toolEndEvent);
    sse.close();
    await act(() => send);

    const step = result.current.messagesBySession["s1"]?.find((m) => m.role === "tool_step");
    expect(step?.toolStep?.result).toEqual(toolEndEvent.result);
    expect(step?.toolStep?.status).toBe("done");
  });

  it("does not report tool results for a run superseded within its own session", async () => {
    const superseded = createSSE();
    const winner = createSSE();
    const onToolResult = vi.fn();
    const { result } = renderHook(() => useAIStream({ onToolResult }));
    const first = startSend(result, superseded);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // A second send in the SAME session cancels the first run.
    const second = startSend(result, winner);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // The dead run's tool result arrives late — it must be ignored entirely.
    superseded.emit(toolEndEvent);
    superseded.close();
    winner.close();
    await act(async () => {
      await Promise.all([first, second]);
    });

    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("keeps the partial answer when a stream error interrupts the bubble", async () => {
    // The persisted transcript keeps whatever the assistant already said, so a
    // live bubble that replaced it with the error alone would not survive a
    // reload of the same session.
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit(textDelta("Half an answer"));
    sse.emitNamed("error", { message: "boom" });
    sse.close();
    await act(() => send);

    const assistant = result.current.messagesBySession["s1"]?.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("Half an answer\n\nError: boom");
  });

  it("opens a bubble with the error alone when nothing had streamed yet", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emitNamed("error", { message: "boom" });
    sse.close();
    await act(() => send);

    const assistant = result.current.messagesBySession["s1"]?.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("Error: boom");
  });

  // A failed run ends with a named `error` event ({message}) and then, when
  // traced, the trace event. A reload shows the error on the run's last row,
  // with the trace link on that same row.
  const afterUser = (result: { current: ReturnType<typeof useAIStream> }) =>
    result.current.messagesBySession["s1"]
      ?.filter((m) => m.role !== "user")
      .map((m) => [m.role, m.content, m.traceId]);

  it("shows a run error after the partial answer, with the trace link on that bubble", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit(textDelta("partial"));
    sse.emitNamed("error", { message: "agent crashed" });
    sse.emitNamed("trace", { status: "available", traceId: "tr-1" });
    sse.close();
    await act(() => send);

    expect(afterUser(result)).toEqual([["assistant", "partial\n\nError: agent crashed", "tr-1"]]);
  });

  it("shows a run error after a tool step in a new bubble, which gets the trace link", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit(textDelta("looking"));
    sse.emit({ type: "tool_execution_start", toolCallId: "tc1", toolName: "create_dashboard" });
    sse.emit(toolEndEvent);
    sse.emitNamed("error", { message: "agent crashed" });
    sse.emitNamed("trace", { status: "available", traceId: "tr-1" });
    sse.close();
    await act(() => send);

    expect(afterUser(result)).toEqual([
      ["assistant", "looking", undefined],
      ["tool_step", "", undefined],
      ["assistant", "Error: agent crashed", "tr-1"],
    ]);
  });

  it("shows a run that failed before any output as an error bubble with the trace link", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emitNamed("error", { message: "agent crashed" });
    sse.emitNamed("trace", { status: "available", traceId: "tr-1" });
    sse.close();
    await act(() => send);

    expect(afterUser(result)).toEqual([["assistant", "Error: agent crashed", "tr-1"]]);
  });

  it("shows only the model call's error when the run then fails as well", async () => {
    // A reload shows the first error the run recorded, once.
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit(textDelta("partial"));
    sse.emit({ type: "message_end", message: { stopReason: "error", errorMessage: "overloaded" } });
    sse.emitNamed("error", { message: "run failed" });
    sse.close();
    await act(() => send);

    expect(afterUser(result)).toEqual([["assistant", "partial\n\nError: overloaded", undefined]]);
  });

  it("keeps a single error bubble when the connection drops after the run's error", async () => {
    // The run's error was delivered; the reader then rejects before EOF. A
    // reload shows only the first error, so the live chat must too.
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emitNamed("error", { message: "agent crashed" });
    // Let the reader deliver the error frame before the connection breaks.
    await waitFor(() =>
      expect(afterUser(result)).toEqual([["assistant", "Error: agent crashed", undefined]]),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    sse.fail(new Error("network connection lost"));
    await act(() => send);

    expect(afterUser(result)).toEqual([["assistant", "Error: agent crashed", undefined]]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("shows a dropped connection's error when no error came before it", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    sse.emit(textDelta("partial"));
    await waitFor(() => expect(afterUser(result)).toEqual([["assistant", "partial", undefined]]));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    sse.fail(new Error("network connection lost"));
    await act(() => send);

    expect(afterUser(result)).toEqual([
      ["assistant", "partial\n\nError: network connection lost", undefined],
    ]);
    logged.mockRestore();
  });

  // A failed model call ends with its message_end (stopReason "error"), then the
  // trace event and the end of the run. In the review's sequence the run's named
  // `error` follows the message_end: the same failure, so it adds nothing. Either
  // way a reload shows the call's error once, with the trace link on that row.
  const failedCall = {
    type: "message_end",
    message: {
      stopReason: "error",
      errorMessage: "overloaded",
      usage: { input: 900, output: 10, totalTokens: 910, cost: { total: 0 } },
    },
  };
  const callEnd = {
    type: "message_end",
    message: { usage: { input: 800, output: 20, totalTokens: 820, cost: { total: 0 } } },
  };
  const failModelCall = async (
    namedError: boolean,
    before: (sse: ReturnType<typeof createSSE>) => void,
  ) => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const send = startSend(result, sse);

    before(sse);
    sse.emit(failedCall);
    if (namedError) sse.emitNamed("error", { message: "run failed" });
    sse.emitNamed("trace", { status: "available", traceId: "tr-1" });
    if (!namedError) sse.emitNamed("done", {});
    sse.close();
    await act(() => send);
    return afterUser(result);
  };

  for (const namedError of [true, false]) {
    const label = namedError ? "then the run's error" : "alone";

    it(`failed model call after text: trace link on its error bubble (${label})`, async () => {
      const rows = await failModelCall(namedError, (sse) => sse.emit(textDelta("partial")));
      expect(rows).toEqual([["assistant", "partial\n\nError: overloaded", "tr-1"]]);
    });

    it(`failed model call after a tool: trace link on its error bubble (${label})`, async () => {
      const rows = await failModelCall(namedError, (sse) => {
        sse.emit(textDelta("looking"));
        sse.emit(callEnd);
        sse.emit({
          type: "tool_execution_start",
          toolCallId: "tc1",
          toolName: "create_dashboard",
        });
        sse.emit(toolEndEvent);
      });
      expect(rows).toEqual([
        ["assistant", "looking", undefined],
        ["tool_step", "", undefined],
        ["assistant", "Error: overloaded", "tr-1"],
      ]);
    });

    it(`failed model call before any output: trace link on its error bubble (${label})`, async () => {
      const rows = await failModelCall(namedError, () => {});
      expect(rows).toEqual([["assistant", "Error: overloaded", "tr-1"]]);
    });
  }
});

describe("useAIStream confirmation_pending", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const startSend = (
    result: { current: ReturnType<typeof useAIStream> },
    sse: ReturnType<typeof createSSE>,
  ) => {
    fetchMock.mockResolvedValueOnce(sse.response);
    let send!: Promise<void>;
    act(() => {
      send = result.current.sendMessage({ sessionId: "s1", message: "make it", projectId: "p1" });
    });
    return send;
  };

  const toolStart = {
    type: "tool_execution_start",
    toolCallId: "tc1",
    toolName: "create_widget",
    args: { title: "Tokens" },
  };
  const pendingEvent = (decisionId: string) => ({
    type: "confirmation_pending",
    decisionId,
    toolCallId: "tc1",
    toolName: "create_widget",
    args: { title: "Tokens" },
  });
  const findStep = (result: { current: ReturnType<typeof useAIStream> }) =>
    result.current.messagesBySession["s1"]?.find((m) => m.role === "tool_step")?.toolStep;

  it("marks the running tool step pending with its decision id", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));

    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d1" }));
    expect(findStep(result)?.status).toBe("running");
    const steps = result.current.messagesBySession["s1"]!.filter((m) => m.role === "tool_step");
    expect(steps).toHaveLength(1);
  });

  it("replaces the pending entry in place on a second event for the same call", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    sse.emit(pendingEvent("d2"));

    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d2" }));
    const steps = result.current.messagesBySession["s1"]!.filter((m) => m.role === "tool_step");
    expect(steps).toHaveLength(1);
  });

  it("appends a pending tool step when no start event preceded it", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(pendingEvent("d1"));

    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d1" }));
    expect(findStep(result)?.toolName).toBe("create_widget");
    expect(findStep(result)?.args).toEqual({ title: "Tokens" });
    expect(findStep(result)?.status).toBe("running");
  });

  it("carries the event's approval class onto the pending step, and leaves it off when absent", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit({ ...pendingEvent("d1"), toolName: "delete_widget", approvalClass: "approval" });

    await waitFor(() =>
      expect(findStep(result)?.pending).toEqual({ decisionId: "d1", approvalClass: "approval" }),
    );

    // An unknown class is dropped rather than carried as a string the UI never checks.
    sse.emit({ ...pendingEvent("d2"), approvalClass: "some_future_class" });
    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d2" }));
  });

  it("tolerates SSE heartbeat comment lines between events", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emitRaw(": parked, awaiting a decision\n");
    sse.emit(pendingEvent("d1"));

    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d1" }));
  });

  it("clears pending when the tool result lands, turning the card into the receipt", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    await waitFor(() => expect(findStep(result)?.pending).toBeDefined());

    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: { content: [{ type: "text", text: "Created" }] },
      isError: false,
    });

    await waitFor(() => expect(findStep(result)?.status).toBe("done"));
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.skipped).toBeFalsy();
  });

  it("marks a declined result on a still-pending step as skipped", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    await waitFor(() => expect(findStep(result)?.pending).toBeDefined());

    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: {
        content: [{ type: "text", text: "The user chose to skip this call." }],
        details: { kind: "proposal_declined", outcome: "skipped" },
      },
      isError: true,
    });

    await waitFor(() => expect(findStep(result)?.skipped).toBe(true));
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.status).toBe("error");
  });

  it("keeps a real failure on a still-pending step labelled as an error, not a skip", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    await waitFor(() => expect(findStep(result)?.pending).toBeDefined());

    // A confirmed write that fails fast: its errored result lands before the
    // create decision's response clears `pending` locally. Only a declined
    // proposal carries proposal_declined details — this one is a failure.
    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: { content: [{ type: "text", text: "dashboard not found" }] },
      isError: true,
    });

    await waitFor(() => expect(findStep(result)?.status).toBe("error"));
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.skipped).toBeFalsy();
  });

  it("never marks an ordinary tool error as skipped", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: { content: [{ type: "text", text: "boom" }] },
      isError: true,
    });

    await waitFor(() => expect(findStep(result)?.status).toBe("error"));
    expect(findStep(result)?.skipped).toBeFalsy();
  });

  it("labels a revision from its proposal_declined details, overriding the local skip", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    await waitFor(() => expect(findStep(result)?.pending).toBeDefined());

    // The chat-revise path collapses the step locally as a skip first; the
    // declined result's details must correct the label to revised.
    act(() => {
      result.current.resolvePendingDecision("s1", "tc1", "skip");
    });
    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: {
        content: [{ type: "text", text: "This tool call was NOT executed." }],
        details: { kind: "proposal_declined", outcome: "revised", text: "make it a bar chart" },
      },
      isError: true,
    });

    await waitFor(() => expect(findStep(result)?.revisedText).toBe("make it a bar chart"));
    expect(findStep(result)?.skipped).toBeFalsy();
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.status).toBe("error");
  });

  it("marks a skip from its proposal_declined details even when never seen pending", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "create_widget",
      result: {
        content: [{ type: "text", text: "This tool call was NOT executed." }],
        details: { kind: "proposal_declined", outcome: "skipped" },
      },
      isError: true,
    });

    await waitFor(() => expect(findStep(result)?.skipped).toBe(true));
    expect(findStep(result)?.revisedText).toBeUndefined();
  });

  it("resolvePendingDecision clears pending on create and marks skip as skipped", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    startSend(result, sse);

    sse.emit(toolStart);
    sse.emit(pendingEvent("d1"));
    await waitFor(() => expect(findStep(result)?.pending).toBeDefined());

    act(() => {
      result.current.resolvePendingDecision("s1", "tc1", "create");
    });
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.skipped).toBeFalsy();

    sse.emit(pendingEvent("d2"));
    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d2" }));

    act(() => {
      result.current.resolvePendingDecision("s1", "tc1", "skip");
    });
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.skipped).toBe(true);
  });
});

describe("useAIStream releases parked steps when their run ends", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const toolStart = {
    type: "tool_execution_start",
    toolCallId: "tc1",
    toolName: "create_widget",
    args: { title: "Tokens" },
  };
  const pendingEvent = {
    type: "confirmation_pending",
    decisionId: "d1",
    toolCallId: "tc1",
    toolName: "create_widget",
    args: { title: "Tokens" },
  };
  const findStep = (result: { current: ReturnType<typeof useAIStream> }) =>
    result.current.messagesBySession["s1"]?.find((m) => m.role === "tool_step")?.toolStep;

  /** Start a run in s1 and park tc1 on it. The run's promise comes back
   *  wrapped so awaiting this helper does not wait for the run itself. */
  const parkCall = async (
    result: { current: ReturnType<typeof useAIStream> },
    sse: ReturnType<typeof createSSE>,
  ) => {
    fetchMock.mockResolvedValueOnce(sse.response);
    let send!: Promise<void>;
    act(() => {
      send = result.current.sendMessage({ sessionId: "s1", message: "make it", projectId: "p1" });
    });
    sse.emit(toolStart);
    sse.emit(pendingEvent);
    await waitFor(() => expect(findStep(result)?.pending).toEqual({ decisionId: "d1" }));
    return { send };
  };

  const expectReleased = (result: { current: ReturnType<typeof useAIStream> }) => {
    expect(findStep(result)?.pending).toBeUndefined();
    expect(findStep(result)?.skipped).toBe(true);
    expect(findStep(result)?.status).toBe("done");
  };

  it("abortSession releases the session's parked step as skipped", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    await parkCall(result, sse);

    act(() => {
      result.current.abortSession("s1");
    });

    expectReleased(result);
  });

  it("abortAll releases parked steps in every session", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    await parkCall(result, sse);

    act(() => {
      result.current.abortAll();
    });

    expectReleased(result);
  });

  it("a server error event releases the parked step", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const { send } = await parkCall(result, sse);

    sse.emitNamed("error", { message: "model exploded" });
    sse.close();
    await act(() => send);

    expectReleased(result);
    expect(result.current.messagesBySession["s1"]?.some((m) => m.content.startsWith("Error"))).toBe(
      true,
    );
  });

  it("a stream closing without a tool result releases the parked step", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    const { send } = await parkCall(result, sse);

    sse.close();
    await act(() => send);

    expectReleased(result);
  });

  it("a superseding send in the same session releases the prior run's parked step", async () => {
    const sse = createSSE();
    const { result } = renderHook(() => useAIStream());
    await parkCall(result, sse);

    fetchMock.mockResolvedValueOnce(createSSE().response);
    act(() => {
      void result.current.sendMessage({ sessionId: "s1", message: "again", projectId: "p1" });
    });

    await waitFor(() => expectReleased(result));
  });
});

describe("useAIStream settles running steps when their run ends", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const start = (toolCallId: string) => ({
    type: "tool_execution_start",
    toolCallId,
    toolName: "bash",
    args: { command: "sleep 60" },
  });
  const statuses = (result: { current: ReturnType<typeof useAIStream> }) =>
    (result.current.messagesBySession["s1"] ?? []).flatMap((m) => m.toolStep?.status ?? []);

  /** Start a run in s1 with one finished step and one still running. */
  const runTools = async (result: { current: ReturnType<typeof useAIStream> }) => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    let send!: Promise<void>;
    act(() => {
      send = result.current.sendMessage({ sessionId: "s1", message: "go", projectId: "p1" });
    });
    sse.emit(start("tc1"));
    sse.emit({ type: "tool_execution_end", toolCallId: "tc1", result: "ok", isError: false });
    sse.emit(start("tc2"));
    await waitFor(() => expect(statuses(result)).toEqual(["done", "running"]));
    return { sse, send };
  };

  it("marks the running step interrupted when the connection drops", async () => {
    const { result } = renderHook(() => useAIStream());
    const { sse, send } = await runTools(result);

    sse.fail(new Error("network error"));
    await act(() => send);

    expect(statuses(result)).toEqual(["done", "interrupted"]);
  });

  it("marks it interrupted when the run fails", async () => {
    const { result } = renderHook(() => useAIStream());
    const { sse, send } = await runTools(result);

    sse.emitNamed("error", { message: "model exploded" });
    sse.close();
    await act(() => send);

    expect(statuses(result)).toEqual(["done", "interrupted"]);
  });

  it("marks it interrupted when the run is aborted", async () => {
    const { result } = renderHook(() => useAIStream());
    await runTools(result);

    act(() => {
      result.current.abortSession("s1");
    });

    expect(statuses(result)).toEqual(["done", "interrupted"]);
  });
});

describe("useAIStream runSettled", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  /** Whether `promise` has resolved by the next macrotask, without waiting on it. */
  const resolvedSoon = async (promise: Promise<void>) => {
    let resolved = false;
    void promise.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    return resolved;
  };

  const start = (result: { current: ReturnType<typeof useAIStream> }) => {
    let send!: Promise<void>;
    act(() => {
      send = result.current.sendMessage({ sessionId: "s1", message: "hi", projectId: "p1" });
    });
    return send;
  };

  it("resolves at once for a session no run owns", async () => {
    const { result } = renderHook(() => useAIStream());
    expect(await resolvedSoon(result.current.runSettled("s1"))).toBe(true);
  });

  it("holds while the session's run is live and resolves once its stream ends", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    const send = start(result);

    const settled = result.current.runSettled("s1");
    expect(await resolvedSoon(settled)).toBe(false);

    sse.close();
    await act(() => send);
    expect(await resolvedSoon(settled)).toBe(true);
  });

  it("resolves when the run is aborted", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    start(result);

    const settled = result.current.runSettled("s1");
    expect(await resolvedSoon(settled)).toBe(false);

    act(() => {
      result.current.abortSession("s1");
    });
    expect(await resolvedSoon(settled)).toBe(true);
  });

  it("resolves the superseded run when a newer send takes the session", async () => {
    const sse = createSSE();
    fetchMock.mockResolvedValueOnce(sse.response);
    const { result } = renderHook(() => useAIStream());
    start(result);
    const settled = result.current.runSettled("s1");

    fetchMock.mockResolvedValueOnce(createSSE().response);
    start(result);
    expect(await resolvedSoon(settled)).toBe(true);
    // The newer run is live, so the session as a whole is not settled.
    expect(await resolvedSoon(result.current.runSettled("s1"))).toBe(false);
  });
});
