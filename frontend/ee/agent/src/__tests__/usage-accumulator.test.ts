import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";

const mocks = vi.hoisted(() => ({
  calculateCost: vi.fn(async () => 0.42),
}));

vi.mock("@traceroot/core", () => ({
  calculateCost: mocks.calculateCost,
  priceReportedCall: async (
    modelId: string,
    call: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
      cacheWrite1h?: number;
      cost: number;
    },
  ) => {
    if (call.cost > 0) return call.cost;
    return mocks.calculateCost(
      modelId,
      call.input,
      call.output,
      call.cacheRead ?? 0,
      call.cacheWrite ?? 0,
      call.cacheWrite1h ?? 0,
    );
  },
}));

import { UsageAccumulator, withEstimatedOutput } from "../usage-accumulator.js";

const messageEnd = (usage: Record<string, unknown>, model = "test-model"): AgentEvent =>
  ({
    type: "message_end",
    message: {
      model,
      provider: "test-provider",
      usage,
      stopReason: "stop",
    } as never,
  }) as AgentEvent;

describe("UsageAccumulator", () => {
  beforeEach(() => {
    mocks.calculateCost.mockClear();
    mocks.calculateCost.mockResolvedValue(0.42);
  });

  it("sums usage across message_end events and uses the stream-reported cost", async () => {
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5, cost: { total: 0.01 } }));
    acc.onEvent(messageEnd({ input: 20, output: 15, cost: { total: 0.02 } }));

    const usage = await acc.toTokenUsage(false);
    expect(usage).toEqual({
      model: "test-model",
      provider: "test-provider",
      isByok: false,
      inputTokens: 30,
      outputTokens: 20,
      cost: expect.closeTo(0.03),
    });
    expect(mocks.calculateCost).not.toHaveBeenCalled();
  });

  it("prices each unpriced call on its own counts instead of the sum", async () => {
    mocks.calculateCost.mockResolvedValueOnce(0.02).mockResolvedValueOnce(0.02);
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 20_000, output: 0 }));
    acc.onEvent(messageEnd({ input: 20_000, output: 0 }));

    const usage = await acc.toTokenUsage(false);
    expect(mocks.calculateCost).toHaveBeenNthCalledWith(1, "test-model", 20_000, 0, 0, 0, 0);
    expect(mocks.calculateCost).toHaveBeenNthCalledWith(2, "test-model", 20_000, 0, 0, 0, 0);
    expect(usage?.inputTokens).toBe(40_000);
    expect(usage?.cost).toBeCloseTo(0.04);
  });

  it("falls back to the pricing table when the stream reports zero cost", async () => {
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1 }));

    const usage = await acc.toTokenUsage(true);
    expect(mocks.calculateCost).toHaveBeenCalledWith("test-model", 10, 5, 2, 1, 0);
    expect(usage).toMatchObject({ isByok: true, cost: 0.42 });
  });

  it("asks the catalogue for a 300K-token gpt-5.6-sol call when the stream reported 0", async () => {
    // Long-context models zero pi-ai's flat rates, so usage.cost.total is 0.
    // The long card itself is covered in model-pricing.test.ts.
    mocks.calculateCost.mockResolvedValueOnce(2.4);
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 300_000, output: 0, cost: { total: 0 } }, "gpt-5.6-sol"));

    const usage = await acc.toTokenUsage(false);
    expect(mocks.calculateCost).toHaveBeenCalledWith("gpt-5.6-sol", 300_000, 0, 0, 0, 0);
    expect(usage?.cost).toBe(2.4);
  });

  it("keeps a reported cost when the message carried no tokens", async () => {
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ cost: { total: 0.01 } }));

    const usage = await acc.toTokenUsage(false);
    expect(mocks.calculateCost).not.toHaveBeenCalled();
    expect(usage?.cost).toBeCloseTo(0.01);
  });

  it("warns when pricing is missing so the run is visibly unbilled", async () => {
    mocks.calculateCost.mockResolvedValueOnce(0);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5 }));

    const usage = await acc.toTokenUsage(false);
    expect(usage?.cost).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("test-model"));
    warnSpy.mockRestore();
  });

  it("warns for a cache-only run too, so it is not silently unbilled", async () => {
    mocks.calculateCost.mockResolvedValueOnce(0);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 0, output: 0, cacheRead: 900, cacheWrite: 100 }));

    const usage = await acc.toTokenUsage(false);
    expect(usage?.cost).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("test-model"));
    warnSpy.mockRestore();
  });

  it("survives a failing pricing lookup with a zero-cost fallback", async () => {
    mocks.calculateCost.mockRejectedValueOnce(new Error("pricing db down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5 }));

    const usage = await acc.toTokenUsage(false);
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 5, cost: 0 });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("keeps stream-reported costs when the pricing lookup fails mid-run", async () => {
    mocks.calculateCost.mockRejectedValueOnce(new Error("pricing db down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5, cost: { total: 0.01 } }));
    acc.onEvent(messageEnd({ input: 20, output: 0 }));

    const usage = await acc.toTokenUsage(false);
    expect(usage?.cost).toBeCloseTo(0.01);
    errorSpy.mockRestore();
  });

  it("carries the last reported cumulative session total", async () => {
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 10, output: 5, totalTokens: 100, cost: { total: 0.01 } }));
    acc.onEvent(messageEnd({ input: 20, output: 15, totalTokens: 250, cost: { total: 0.02 } }));

    const usage = await acc.toTokenUsage(false);
    expect(usage?.totalTokens).toBe(250);
  });

  it("returns undefined when the run produced no model (nothing to bill)", async () => {
    const acc = new UsageAccumulator();
    expect(await acc.toTokenUsage(false)).toBeUndefined();
    expect(mocks.calculateCost).not.toHaveBeenCalled();
  });

  it("still reports a zero-token run that named a model — the persister decides whether it is billable", async () => {
    // A first-request failure (bad key, 401/429) ends with a model and no
    // tokens. The accumulator reports what it saw; StreamPersister.finish is
    // where a run that produced nothing has its usage dropped.
    const acc = new UsageAccumulator();
    acc.onEvent(messageEnd({ input: 0, output: 0, cost: { total: 0 } }));
    mocks.calculateCost.mockResolvedValueOnce(0);

    const usage = await acc.toTokenUsage(false);
    expect(usage).toMatchObject({ model: "test-model", inputTokens: 0, outputTokens: 0, cost: 0 });
  });

  it("ignores events other than message_end", async () => {
    const acc = new UsageAccumulator();
    acc.onEvent({ type: "turn_start" } as AgentEvent);
    acc.onEvent({
      type: "message_update",
      message: {} as never,
      assistantMessageEvent: { type: "text_delta", delta: "x" } as never,
    } as AgentEvent);
    expect(await acc.toTokenUsage(false)).toBeUndefined();
  });
});

describe("withEstimatedOutput", () => {
  const cut = (content: unknown[], usage: Record<string, unknown>) =>
    ({
      content,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: {},
        ...usage,
      },
    }) as unknown as Parameters<typeof withEstimatedOutput>[0];

  it("counts text, reasoning and tool arguments at four characters a token", () => {
    const message = cut(
      [
        { type: "thinking", thinking: "abcd" },
        { type: "text", text: "abcdefgh" },
        { type: "toolCall", arguments: { a: 1 } },
      ],
      { input: 5, output: 1, totalTokens: 6 },
    );
    expect(withEstimatedOutput(message).usage).toMatchObject({ output: 5, totalTokens: 10 });
  });

  it("keeps a higher reported count, and a reply that never started", () => {
    const reported = cut([{ type: "text", text: "abcdefgh" }], { output: 50 });
    expect(withEstimatedOutput(reported)).toBe(reported);
    const empty = cut([], {});
    expect(withEstimatedOutput(empty)).toBe(empty);
  });

  it("does not invent a total for a provider that reported none", () => {
    const message = cut([{ type: "text", text: "abcdefgh" }], {});
    expect(withEstimatedOutput(message).usage).toMatchObject({ output: 2, totalTokens: 0 });
  });
});
