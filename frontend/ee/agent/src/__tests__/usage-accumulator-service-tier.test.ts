/**
 * A run's recorded cost follows the OpenAI service tier that served each call.
 *
 * Each call goes through a real pi-ai Responses transport (fetch stubbed with a
 * terminal response.completed event, no network), the real model resolver and the
 * agent's UsageAccumulator, which prices it with the real priceReportedCall. The
 * price table is the shipped catalogue, as syncStandardPrices writes it. Two
 * transports run every case: pi-ai 0.80.3's `stream`, which the worker uses, and
 * pi-agent-core's Agent with its default stream function, which is how agent runs
 * call the model: that is pi-agent-core's own pi-ai, 0.74.0.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";

const { rows } = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("../../../../packages/core/src/lib/prisma.ts", () => ({
  prisma: {
    modelProvider: { findUnique: vi.fn(), findMany: vi.fn() },
    standardModel: { findMany: vi.fn(async () => rows) },
  },
}));
vi.mock("../../../../packages/core/src/lib/encryption.ts", () => ({ decryptKey: vi.fn() }));
// The real pricing functions, without loading the whole core package.
vi.mock("@traceroot/core", async () => {
  const lookup = await import("../../../../packages/core/src/model-pricing/lookup.ts");
  return { priceReportedCall: lookup.priceReportedCall };
});

import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { resolvePiModel } from "../../../../packages/core/src/model-resolver.ts";
import catalogue from "../../../../packages/core/src/standard-model-prices.json" with { type: "json" };
import { UsageAccumulator } from "../usage-accumulator.js";

type Rates = Record<string, number | null | undefined>;
for (const row of catalogue as Array<{
  modelName: string;
  matchPattern: string;
  regionalPremium?: number | null;
  longContext?: { thresholdTokens: number; prices: Rates } | null;
  prices: Rates;
}>) {
  const priced = (rates: Rates | undefined, suffix: string) =>
    Object.entries(rates ?? {}).flatMap(([usageType, price]) =>
      price == null ? [] : [{ usageType: `${usageType}${suffix}`, price }],
    );
  rows.push({
    modelName: row.modelName,
    matchPattern: row.matchPattern,
    regionalPremium: row.regionalPremium ?? null,
    longContextThreshold: row.longContext?.thresholdTokens ?? null,
    prices: [...priced(row.prices, ""), ...priced(row.longContext?.prices, "_long")],
  });
}

afterEach(() => vi.unstubAllGlobals());

type Model = ReturnType<typeof resolvePiModel>;
type Message = { role?: string; stopReason?: string };

/** Run one call and feed its message_end into `accumulator`; returns the reply. */
const TRANSPORTS: Record<
  string,
  (model: Model, accumulator: UsageAccumulator) => Promise<Message>
> = {
  "pi-ai 0.80.3": async (model, accumulator) => {
    const message = await stream(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      { apiKey: "test-key" },
    ).result();
    accumulator.onEvent({ type: "message_end", message } as unknown as AgentEvent);
    return message;
  },
  "agent loop, pi-ai 0.74.0": async (model, accumulator) => {
    const agent = new Agent({
      initialState: { systemPrompt: "", model, thinkingLevel: "off", tools: [] },
      getApiKey: async () => "test-key",
    });
    agent.subscribe((event) => accumulator.onEvent(event));
    await agent.prompt("test");
    return agent.state.messages.at(-1) as Message;
  },
};

interface Call {
  input: number;
  cached?: number;
  output?: number;
}

/** One call served on `tier`, recorded the way an agent run records it. */
async function recordedCost(
  transport: string,
  modelId: string,
  byok: boolean,
  tier: string,
  call: Call,
): Promise<number> {
  const model = resolvePiModel(
    modelId,
    byok ? { adapter: "openai", key: "test-key", baseUrl: null, config: null } : null,
  );
  const output = call.output ?? 0;
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_test",
      status: "completed",
      output: [],
      service_tier: tier,
      usage: {
        input_tokens: call.input,
        output_tokens: output,
        total_tokens: call.input + output,
        input_tokens_details: { cached_tokens: call.cached ?? 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  };
  const fetch = vi.fn(
    async () =>
      new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );
  vi.stubGlobal("fetch", fetch);

  const accumulator = new UsageAccumulator();
  const reply = await TRANSPORTS[transport](model, accumulator);
  expect(reply.role).toBe("assistant");
  expect(reply.stopReason).not.toBe("error");
  expect(fetch).toHaveBeenCalledTimes(1);
  return (await accumulator.toTokenUsage(byok))!.cost;
}

it("keeps a long-context model's reported cost when message_end omits token counts", async () => {
  const accumulator = new UsageAccumulator();
  accumulator.onEvent({
    type: "message_end",
    message: { model: "gpt-5.4", usage: { cost: { total: 0.12 } } },
  } as AgentEvent);

  expect(await accumulator.toTokenUsage(false)).toMatchObject({
    inputTokens: 0,
    outputTokens: 0,
    cost: 0.12,
  });
});

describe("recorded cost by served tier (OpenAI Responses)", () => {
  // $ per call from the price file, Standard / Fast / Flex. A fourth entry of true
  // means bring-your-own-key only: the id is not a hosted system model.
  const CASES: Array<[string, Call, Record<string, number>, boolean?]> = [
    // gpt-5.4: $2.50 / $5 / $1.25 per 1M input below 272K. Past it, long Standard $5
    // and long Flex $2.50; Fast has no long rate listed, so long Standard applies.
    ["gpt-5.4", { input: 100_000 }, { default: 0.25, priority: 0.5, flex: 0.125 }],
    ["gpt-5.4", { input: 300_000 }, { default: 1.5, priority: 1.5, flex: 0.75 }],
    // 60K of the 100K input tokens cached, and 2K output. Flex cached input is the
    // listed $0.13 per 1M, not half of Standard's $0.25.
    [
      "gpt-5.4",
      { input: 100_000, cached: 60_000, output: 2_000 },
      { default: 0.145, priority: 0.29, flex: 0.0728 },
    ],
    // gpt-5.5 Fast is 2.5 times Standard; the model library's factor for it is 2.5.
    ["gpt-5.5", { input: 100_000, output: 2_000 }, { default: 0.56, priority: 1.4, flex: 0.28 }],
    // gpt-6-luna (the default detector model): $0.10 / $0.20 / $0.05 per 1M. The model
    // library scales only "priority", so a response that says "fast" is recorded at
    // Standard today.
    ["gpt-6-luna", { input: 100_000 }, { default: 0.01, priority: 0.02, flex: 0.005, fast: 0.01 }],
    // Rows without a long-context card, whose Fast rate is not twice Standard: gpt-5-mini
    // $0.25 / $0.45 per 1M input (no Flex rate listed, so Flex is Standard), gpt-4o
    // $2.50 / $4.25 and gpt-4.1 $2 / $3.50.
    ["gpt-5-mini", { input: 100_000 }, { default: 0.025, priority: 0.045, flex: 0.025 }],
    ["gpt-4o", { input: 100_000 }, { default: 0.25, priority: 0.425 }, true],
    ["gpt-4.1", { input: 100_000 }, { default: 0.2, priority: 0.35 }, true],
    // A dated snapshot is priced from gpt-5.4's row, on its served tier.
    ["gpt-5.4-2026-03-05", { input: 100_000 }, { default: 0.25, priority: 0.5, flex: 0.125 }, true],
    ["gpt-5.4-2026-03-05", { input: 300_000 }, { default: 1.5, priority: 1.5, flex: 0.75 }, true],
  ];

  for (const transport of Object.keys(TRANSPORTS)) {
    for (const [modelId, call, byTier, byokOnly] of CASES) {
      const shape = `${call.input}${call.cached ? `/${call.cached} cached` : ""}${call.output ? ` +${call.output} out` : ""}`;
      for (const [tier, expected] of Object.entries(byTier)) {
        for (const byok of byokOnly ? [true] : [true, false]) {
          it(`${transport}: ${modelId} ${shape} on ${tier} (${byok ? "BYOK" : "hosted"})`, async () => {
            expect(await recordedCost(transport, modelId, byok, tier, call)).toBeCloseTo(
              expected,
              10,
            );
          });
        }
      }
    }
  }
});
