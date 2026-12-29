import { describe, expect, it, vi } from "vitest";

import standardModels from "../standard-model-prices.json" with { type: "json" };

// Bedrock IDs AWS bills at rates no model row has get a row named exactly the ID, at
// AWS's own rates. A GovCloud ID (us-gov.) is not a regional profile: its row carries
// no regionalPremium, and the lookup must bill it as stored.

// A rate a row leaves out is undefined in the JSON's inferred type.
type Rates = Record<string, number | null | undefined>;
type Entry = {
  modelName: string;
  matchPattern: string;
  regionalPremium?: number;
  longContext?: { thresholdTokens: number; prices: Rates };
  prices: Rates;
};

// The real catalogue as syncStandardPrices stores it: one price row per non-null rate.
function storedRows() {
  return (standardModels as Entry[]).map((entry) => ({
    modelName: entry.modelName,
    matchPattern: entry.matchPattern,
    regionalPremium: entry.regionalPremium ?? null,
    longContextThreshold: entry.longContext?.thresholdTokens ?? null,
    prices: [
      ...Object.entries(entry.prices),
      ...Object.entries(entry.longContext?.prices ?? {}).map(
        ([key, price]) => [`${key}_long`, price] as const,
      ),
    ]
      .filter(([, price]) => price != null)
      .map(([usageType, price]) => ({ usageType, price })),
  }));
}

async function lookupWithRealCatalogue() {
  vi.resetModules();
  vi.doMock("../lib/prisma", () => ({
    prisma: { standardModel: { findMany: vi.fn().mockResolvedValue(storedRows()) } },
  }));
  return import("../model-pricing/lookup.ts");
}

const PER_M = 1e-6;

describe("getModelPricing — Bedrock rows named after their ID", () => {
  it("stores every GovCloud row without a regionalPremium", () => {
    // us-gov. is not a regional prefix, so the lookup ignores a premium stored on it and
    // the rate assertions below cannot catch one. Keep the field unset.
    const govCloud = (standardModels as Entry[]).filter((entry) =>
      entry.modelName.startsWith("us-gov."),
    );
    expect(govCloud.length).toBeGreaterThan(0);
    expect(govCloud.filter((entry) => entry.regionalPremium != null)).toEqual([]);
  });

  it("bills a GovCloud ID at AWS's GovCloud rates, with no regional premium", async () => {
    const { getModelPricing } = await lookupWithRealCatalogue();
    const opus = await getModelPricing("us-gov.anthropic.claude-opus-5-5");
    expect(opus?.input).toBeCloseTo(4.8 * PER_M, 12);
    expect(opus?.output).toBeCloseTo(24 * PER_M, 12);
    expect(opus?.cacheRead).toBeCloseTo(0.24 * PER_M, 12);
    expect(opus?.cacheWrite).toBeCloseTo(6 * PER_M, 12);
    expect(opus?.cacheWrite1h).toBeCloseTo(9.6 * PER_M, 12);

    const grok = await getModelPricing("us-gov.xai.grok-4.7");
    expect(grok?.input).toBeCloseTo(2.64 * PER_M, 12);
    expect(grok?.output).toBeCloseTo(7.92 * PER_M, 12);
    expect(grok?.cacheRead).toBeCloseTo(0.66 * PER_M, 12);
    expect(grok?.cacheWrite).toBeNull();

    const cyber = await getModelPricing("us-gov.openai.gpt-5.6-cyber");
    expect(cyber?.input).toBeCloseTo(16.875 * PER_M, 12);
    expect(cyber?.output).toBeCloseTo(101.25 * PER_M, 12);
    expect(cyber?.cacheRead).toBeCloseTo(1.6875 * PER_M, 12);
    expect(cyber?.cacheWrite).toBeCloseTo(21.09375 * PER_M, 12);
    expect(cyber?.long).toBeNull();
  });

  it("keeps AWS's GovCloud long-context card", async () => {
    const { getModelPricing, calculateCostFromPricing } = await lookupWithRealCatalogue();
    const haiku = await getModelPricing("us-gov.anthropic.claude-haiku-5-5");
    expect(haiku?.long?.threshold).toBe(100_000);
    expect(haiku?.long?.prices.input).toBeCloseTo(0.6 * PER_M, 12);
    expect(haiku?.long?.prices.output).toBeCloseTo(3 * PER_M, 12);
    expect(calculateCostFromPricing(haiku!, 150_000, 1_000)).toBeCloseTo(
      (150_000 * 0.6 + 1_000 * 3) * PER_M,
      12,
    );
  });

  it("leaves GovCloud spellings AWS does not list unpriced", async () => {
    const { getModelPricing } = await lookupWithRealCatalogue();
    expect(await getModelPricing("us-gov.anthropic.claude-opus-5-5-v1:0")).toBeNull();
    expect(await getModelPricing("us-gov.openai.gpt-5-4")).toBeNull();
  });

  it("bills Kimi K3's Bedrock cache writes at AWS's rate", async () => {
    const { getModelPricing } = await lookupWithRealCatalogue();
    const global = await getModelPricing("global.moonshotai.kimi-k3");
    expect(global?.input).toBeCloseTo(3 * PER_M, 12);
    expect(global?.cacheWrite).toBeCloseTo(3.75 * PER_M, 12);
    expect(global?.cacheWrite1h).toBeNull();
    // us. and in. take the 1.1 regional premium over the row's global card.
    for (const id of ["us.moonshotai.kimi-k3", "in.moonshotai.kimi-k3"]) {
      const regional = await getModelPricing(id);
      expect(regional?.input).toBeCloseTo(3.3 * PER_M, 12);
      expect(regional?.output).toBeCloseTo(16.5 * PER_M, 12);
      expect(regional?.cacheRead).toBeCloseTo(0.33 * PER_M, 12);
      expect(regional?.cacheWrite).toBeCloseTo(4.125 * PER_M, 12);
    }
    const moonshot = await getModelPricing("kimi-k3");
    expect(moonshot?.cacheWrite).toBeCloseTo(3 * PER_M, 12);
    expect(await getModelPricing("moonshotai.kimi-k3")).toBeNull();
  });

  it("prices the model's other Bedrock IDs as before", async () => {
    const { getModelPricing } = await lookupWithRealCatalogue();
    const global = await getModelPricing("global.anthropic.claude-opus-5-5");
    const regional = await getModelPricing("us.anthropic.claude-opus-5-5");
    expect(global?.input).toBeCloseTo(4 * PER_M, 12);
    expect(regional?.input).toBeCloseTo(4.4 * PER_M, 12);
    expect(regional?.cacheWrite).toBeCloseTo(5.5 * PER_M, 12);
  });
});
