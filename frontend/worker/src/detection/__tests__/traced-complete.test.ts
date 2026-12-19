import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { SimpleSpanProcessor, InMemorySpanExporter } from "@opentelemetry/sdk-trace-node";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { SpanStatusCode, trace } from "@opentelemetry/api";

const { mockComplete, mockInitialize, mockFlush, mockShutdown, mockLookup } = vi.hoisted(() => ({
  mockComplete: vi.fn(),
  mockLookup: vi.fn(),
  mockInitialize: vi.fn(),
  mockFlush: vi.fn(),
  mockShutdown: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete: mockComplete }));
vi.mock("node:dns", () => ({ lookup: mockLookup }));
// SDK stand-in: initialize is a no-op (a real provider is registered below);
// observe opens a REAL active span so the shim's child parents into it, the
// way the SDK's startActiveSpan does. isTracingActive reports true because this
// file's provider IS the pipeline under test — the emitter refuses to trace when
// it reports false, which is what makes the guard meaningful in production.
vi.mock("@traceroot-ai/traceroot", () => ({
  TraceRoot: {
    initialize: mockInitialize,
    flush: mockFlush,
    shutdown: mockShutdown,
    isTracingActive: () => true,
  },
  observe: async (opts: { name: string }, fn: () => Promise<unknown>) =>
    trace.getTracer("sdk").startActiveSpan(opts.name, async (span) => {
      try {
        return await fn();
      } finally {
        span.end();
      }
    }),
}));

import { tracedComplete, LLM_IO_CAP } from "../traced-complete.js";
import { withSelfTrace } from "../self-trace-emitter.js";

const MODEL = { id: "claude-opus-4-8", provider: "anthropic", api: "anthropic-messages" };
const CTX = {
  systemPrompt: "You are a judge.",
  messages: [{ role: "user", content: "DETECTOR: Failure...", timestamp: 1 }],
  tools: [],
};
const RESPONSE = {
  role: "assistant",
  content: [
    { type: "toolCall", name: "submit_result", arguments: { identified: true, summary: "found" } },
  ],
  stopReason: "toolUse",
  model: "claude-opus-4-8-20260115",
  provider: "anthropic",
  // pi-ai's Usage: `input` excludes cached tokens; the prompt bulk lives in
  // the cache counts.
  usage: {
    input: 2,
    output: 45,
    cacheRead: 900,
    cacheWrite: 4100,
    cacheWrite1h: 0,
    cost: { total: 0.02 },
  },
};

const META = {
  traceId: "aaaaaaaabbbbccccddddeeeeeeeeeeee",
  projectId: "proj-1",
  name: "detector-run: Latency spike",
  metadata: { detectorId: "det-1", detectorName: "Latency spike", scannedTraceId: "trace-1" },
};

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).register();
});

beforeEach(() => {
  mockLookup.mockReset();
  mockComplete.mockReset();
  mockComplete.mockResolvedValue(RESPONSE);
  vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
  exporter.reset();
});

describe("tracedComplete provider transport", () => {
  it.each([false, true])(
    "blocks a private DNS answer with self-tracing=%s",
    async (selfTracing) => {
      mockLookup.mockImplementation((_host, _options, callback) =>
        callback(null, [{ address: "127.0.0.1", family: 4 }]),
      );
      mockComplete.mockImplementation(() => fetch("https://worker-provider.example/v1/models"));
      const request = () => tracedComplete(MODEL as never, CTX as never, {} as never);
      if (selfTracing) {
        expect(await withSelfTrace(META, request)).toMatchObject({
          ok: false,
          error: { cause: { name: "InvalidProviderUrlError" } },
        });
      } else {
        await expect(request()).rejects.toMatchObject({
          cause: { name: "InvalidProviderUrlError" },
        });
      }
      expect(mockLookup).toHaveBeenCalledWith(
        "worker-provider.example",
        { all: true },
        expect.any(Function),
      );
    },
  );
});

describe("tracedComplete outside a self-trace scope", () => {
  it("passes through without creating any span", async () => {
    const res = await tracedComplete(MODEL as never, CTX as never, {} as never);
    expect(res).toBe(RESPONSE);
    expect(mockComplete).toHaveBeenCalledWith(MODEL, CTX, {});
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });
});

describe("tracedComplete inside a self-trace scope", () => {
  it("draws a real LLM child span with transcript, model, and tokens", async () => {
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name.startsWith("detector-run"))!;
    const llm = spans.find((s) => s.name === "chat claude-opus-4-8")!;
    expect(llm.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(llm.spanContext().traceId).toBe(root.spanContext().traceId);

    expect(llm.attributes["traceroot.source"]).toBeUndefined();
    expect(llm.attributes["traceroot.project_id"]).toBe("proj-1");
    expect(llm.attributes["traceroot.span.type"]).toBe("LLM");
    // Response model (dated snapshot) wins over the requested id.
    expect(llm.attributes["traceroot.llm.model"]).toBe("claude-opus-4-8-20260115");
    // Input includes cache (2 + 900 + 4100); the cache counts ride along so
    // ingest recovers the uncached part and prices each bucket at its rate.
    expect(llm.attributes["gen_ai.usage.input_tokens"]).toBe(5002);
    expect(llm.attributes["gen_ai.usage.output_tokens"]).toBe(45);
    expect(llm.attributes["gen_ai.usage.cache_read.input_tokens"]).toBe(900);
    expect(llm.attributes["gen_ai.usage.cache_creation.input_tokens"]).toBe(4100);
    expect(llm.attributes["gen_ai.usage.cache_creation.ephemeral_1h_input_tokens"]).toBeUndefined();

    const input = String(llm.attributes["traceroot.span.input"]);
    expect(input).toContain("You are a judge.");
    expect(input).toContain("DETECTOR: Failure...");
    const output = String(llm.attributes["traceroot.span.output"]);
    expect(output).toContain("submit_result");
    expect(output).toContain("found");
  });

  it("truncates oversized transcripts inside the structure, keeping valid JSON", async () => {
    const huge = { ...CTX, messages: [{ role: "user", content: "x".repeat(LLM_IO_CAP * 3) }] };
    await withSelfTrace(META, () => tracedComplete(MODEL as never, huge as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    const recorded = String(llm.attributes["traceroot.span.input"]);
    // The record must stay parseable — the trace view pretty-renders JSON
    // inputs and falls back to raw text on a parse failure, so a cap that
    // slices the serialized JSON mid-string would break rendering.
    const parsed = JSON.parse(recorded) as {
      systemPrompt: string;
      messages: { role: string; content: string }[];
    };
    expect(parsed.systemPrompt).toBe(CTX.systemPrompt);
    expect(parsed.messages[0].content.length).toBeLessThanOrEqual(LLM_IO_CAP + 1);
    expect(parsed.messages[0].content.endsWith("…")).toBe(true);
  });

  it("never splits a surrogate pair at the truncation cap", async () => {
    // An emoji (surrogate pair) straddling the cap: a naive slice would leave
    // a dangling high surrogate as the last recorded character.
    const straddling = `${"x".repeat(LLM_IO_CAP - 1)}😀${"y".repeat(100)}`;
    const huge = { ...CTX, messages: [{ role: "user", content: straddling }] };
    await withSelfTrace(META, () => tracedComplete(MODEL as never, huge as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    const parsed = JSON.parse(String(llm.attributes["traceroot.span.input"])) as {
      messages: { content: string }[];
    };
    const content = parsed.messages[0].content;
    expect(content.endsWith("…")).toBe(true);
    // The dangling high surrogate was dropped, not recorded.
    const beforeEllipsis = content.charCodeAt(content.length - 2);
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
  });

  it("redacts credential-shaped text in the input transcript and the output", async () => {
    // The detector prompt embeds sampled trace/finding data and the digest
    // summarizer embeds sampled detector summaries — neither is otherwise
    // passed through the shared redactor before landing in a self-trace span.
    const credentialCtx = {
      ...CTX,
      messages: [
        {
          role: "user",
          content: "api_key=sk-live-abcdefghijklmnop\nAuthorization: Bearer abc.def.ghi",
          timestamp: 1,
        },
      ],
    };
    mockComplete.mockResolvedValue({
      ...RESPONSE,
      content: [{ type: "text", text: "found it: token=supersecretvalue123" }],
    });
    await withSelfTrace(META, () =>
      tracedComplete(MODEL as never, credentialCtx as never, {} as never),
    );

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    const input = String(llm.attributes["traceroot.span.input"]);
    const output = String(llm.attributes["traceroot.span.output"]);
    expect(input).not.toContain("abcdefghijklmnop");
    expect(input).not.toContain("abc.def.ghi");
    expect(input).toContain("[REDACTED]");
    expect(output).not.toContain("supersecretvalue123");
    expect(output).toContain("[REDACTED]");
  });

  it("redacts a structured credential field in the transcript by its key", async () => {
    // A `password` value on its own has no shape the text patterns can
    // recognise; the walker must blank it because of the key it sits under.
    const structuredCtx = {
      ...CTX,
      messages: [
        {
          role: "user",
          content: "sampled span",
          metadata: { db: { password: "hunter2" }, api_token: 12345 },
          timestamp: 1,
        },
      ],
    };
    await withSelfTrace(META, () =>
      tracedComplete(MODEL as never, structuredCtx as never, {} as never),
    );

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    const input = String(llm.attributes["traceroot.span.input"]);
    expect(input).not.toContain("hunter2");
    expect(input).not.toContain("12345");
    expect(input).toContain('"password":"[REDACTED]"');
    expect(input).toContain('"api_token":"[REDACTED]"');
  });

  it("marks aborted (timed-out) responses as errored spans", async () => {
    // sandbox-eval's watchdog timeout resolves with stopReason "aborted"
    // instead of throwing — the span must not read as a healthy call.
    mockComplete.mockResolvedValue({
      ...RESPONSE,
      content: [],
      stopReason: "aborted",
    });
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    expect(llm.status.code).toBe(SpanStatusCode.ERROR);
    expect(llm.status.message).toBe("aborted (timeout)");
  });

  it("marks provider-error responses as errored spans", async () => {
    mockComplete.mockResolvedValue({
      ...RESPONSE,
      content: [],
      stopReason: "error",
      errorMessage: "401 bad key",
    });
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    expect(llm.status.code).toBe(SpanStatusCode.ERROR);
    expect(llm.status.message).toBe("401 bad key");
  });

  it("marks thrown calls as errored and rethrows", async () => {
    mockComplete.mockRejectedValue(new Error("network down"));
    const run = await withSelfTrace(META, () =>
      tracedComplete(MODEL as never, CTX as never, {} as never),
    );
    expect(run.ok).toBe(false);

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    expect(llm.status.code).toBe(SpanStatusCode.ERROR);
    expect(llm.status.message).toBe("network down");
  });

  it("a retried eval produces one span per attempt", async () => {
    await withSelfTrace(META, async () => {
      await tracedComplete(MODEL as never, CTX as never, {} as never);
      await tracedComplete(MODEL as never, CTX as never, {} as never);
    });
    const llmSpans = exporter.getFinishedSpans().filter((s) => s.name.startsWith("chat"));
    expect(llmSpans).toHaveLength(2);
  });

  it("reports input with cache reads and writes included", async () => {
    mockComplete.mockResolvedValue({
      ...RESPONSE,
      usage: { input: 100, output: 5, cacheRead: 80, cacheWrite: 10 },
    });
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    expect(llm.attributes["gen_ai.usage.input_tokens"]).toBe(190);
    expect(llm.attributes["gen_ai.usage.cache_read.input_tokens"]).toBe(80);
    expect(llm.attributes["gen_ai.usage.cache_creation.input_tokens"]).toBe(10);
  });

  it("does not add the 1-hour cache write, which is part of the cache write", async () => {
    mockComplete.mockResolvedValue({
      ...RESPONSE,
      usage: { input: 100, output: 5, cacheRead: 80, cacheWrite: 10, cacheWrite1h: 6 },
    });
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    expect(llm.attributes["gen_ai.usage.input_tokens"]).toBe(190);
    expect(llm.attributes["gen_ai.usage.cache_creation.ephemeral_1h_input_tokens"]).toBe(6);
  });

  it("records partial usage (only input) without crashing", async () => {
    mockComplete.mockResolvedValue({ ...RESPONSE, usage: { input: 7 } });
    await withSelfTrace(META, () => tracedComplete(MODEL as never, CTX as never, {} as never));

    const llm = exporter.getFinishedSpans().find((s) => s.name.startsWith("chat"))!;
    // No cache counts: input is reported unchanged.
    expect(llm.attributes["gen_ai.usage.input_tokens"]).toBe(7);
    expect(llm.attributes["gen_ai.usage.output_tokens"]).toBeUndefined();
    expect(llm.attributes["gen_ai.usage.cache_read.input_tokens"]).toBeUndefined();
  });

  it("degrades to an untraced call when the transcript cannot be serialized", async () => {
    // A BigInt in the transcript makes JSON.stringify throw. Span setup is
    // best-effort, so tracedComplete must still return the response and never
    // throw into the detector run — no chat span, but the call succeeds.
    const unserializable = { ...CTX, messages: [{ role: "user", content: 10n }] };
    let result: unknown;
    const run = await withSelfTrace(META, async () => {
      result = await tracedComplete(MODEL as never, unserializable as never, {} as never);
      return "ok";
    });
    expect(run.ok).toBe(true);
    expect(result).toEqual(RESPONSE);
    expect(exporter.getFinishedSpans().some((s) => s.name.startsWith("chat"))).toBe(false);
  });
});

describe("concurrent self-traces stay isolated", () => {
  it("attributes each judge span to its own run's project, no cross-bleed", async () => {
    const metaA = { ...META, traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", projectId: "proj-a" };
    const metaB = { ...META, traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", projectId: "proj-b" };

    // Interleave two runs: A yields before its judge call so B runs in between.
    await Promise.all([
      withSelfTrace(metaA, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return tracedComplete(MODEL as never, CTX as never, {} as never);
      }),
      withSelfTrace(metaB, () => tracedComplete(MODEL as never, CTX as never, {} as never)),
    ]);

    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith("chat"));
    expect(chats).toHaveLength(2);
    const projects = chats.map((s) => s.attributes["traceroot.project_id"]).sort();
    expect(projects).toEqual(["proj-a", "proj-b"]);
  });
});
