import { describe, expect, it, vi } from "vitest";

import standardModels from "../standard-model-prices.json" with { type: "json" };

// Groq's rows are named groq/<model ID> and priced by the Python worker only for spans
// that name Groq. This lookup prices TraceRoot's own model calls, which never go to
// Groq, so it keeps pricing by model ID alone: OpenAI's gpt-oss IDs stay unpriced here.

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
  return (await import("../model-pricing/lookup.ts")).getModelPricing;
}

describe("getModelPricing — host rows in the real catalogue", () => {
  it("leaves OpenAI's gpt-oss IDs unpriced", async () => {
    const lookup = await lookupWithRealCatalogue();
    for (const id of ["openai/gpt-oss-120b", "gpt-oss-120b", "openai/gpt-oss-20b"]) {
      expect(await lookup(id)).toBeNull();
    }
  });

  it("reads Groq's rows by their own names", async () => {
    const lookup = await lookupWithRealCatalogue();
    const big = await lookup("groq/openai/gpt-oss-120b");
    expect(big?.input).toBeCloseTo(0.33e-6, 12);
    expect(big?.cacheRead).toBeCloseTo(0.17e-6, 12);
    expect(big?.output).toBeCloseTo(0.71e-6, 12);
    expect(big?.cacheWrite).toBeNull();
    const small = await lookup("groq/openai/gpt-oss-20b");
    expect(small?.input).toBeCloseTo(0.17e-6, 12);
    expect(small?.cacheRead).toBeCloseTo(0.09e-6, 12);
    expect(small?.output).toBeCloseTo(0.36e-6, 12);
  });
});
