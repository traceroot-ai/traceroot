/**
 * A run's recorded cost follows the OpenAI service tier that served each call.
 *
 * Each call goes through the real pi-ai Responses transport (fetch stubbed with a
 * terminal response.completed event, no network), the real model resolver and the
 * agent's UsageAccumulator, which prices it with the real priceReportedCall. The
 * price table is the shipped catalogue, as syncStandardPrices writes it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";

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

/** One call served on `tier`, recorded the way an agent run records it. */
async function recordedCost(
  modelId: string,
  byok: boolean,
  tier: string,
  inputTokens: number,
): Promise<number> {
  const model = resolvePiModel(
    modelId,
    byok ? { adapter: "openai", key: "test-key", baseUrl: null, config: null } : null,
  );
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_test",
      status: "completed",
      output: [],
      service_tier: tier,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 0,
        total_tokens: inputTokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    ),
  );
  const message = await stream(
    model,
    { messages: [{ role: "user", content: "test", timestamp: 1 }] },
    { apiKey: "test-key" },
  ).result();
  expect(message.stopReason).not.toBe("error");

  const accumulator = new UsageAccumulator();
  accumulator.onEvent({ type: "message_end", message } as unknown as AgentEvent);
  return (await accumulator.toTokenUsage(byok))!.cost;
}

describe("recorded cost by served tier (OpenAI Responses)", () => {
  // $ per call from the price file: gpt-5.4 is $2.50 / $5 / $1.25 per 1M input on
  // Standard / Fast / Flex below 272K; past it, long Standard $5 and long Flex $2.50,
  // and Fast has no long rate listed, so long Standard applies.
  const CASES: Array<[string, number, Record<string, number>]> = [
    ["gpt-5.4", 100_000, { default: 0.25, priority: 0.5, flex: 0.125 }],
    ["gpt-5.4", 300_000, { default: 1.5, priority: 1.5, flex: 0.75 }],
    // gpt-6-luna (the default detector model): $0.10 / $0.20 / $0.05 per 1M.
    ["gpt-6-luna", 100_000, { default: 0.01, priority: 0.02, flex: 0.005 }],
  ];

  for (const [modelId, inputTokens, byTier] of CASES) {
    for (const [tier, expected] of Object.entries(byTier)) {
      for (const byok of [true, false]) {
        it(`${modelId} ${inputTokens} input on ${tier} (${byok ? "BYOK" : "hosted"})`, async () => {
          expect(await recordedCost(modelId, byok, tier, inputTokens)).toBeCloseTo(expected, 10);
        });
      }
    }
  }
});
