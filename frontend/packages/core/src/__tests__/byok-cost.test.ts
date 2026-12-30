import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api, Model } from "@earendil-works/pi-ai";

// The price lookup reads the DB copy of standard-model-prices.json that
// syncStandardPrices writes. registryCosts stands in for a pi-ai release whose
// registry rate no longer matches the catalogue row.
const { dbRows, registryCosts } = vi.hoisted(() => ({
  dbRows: [] as unknown[],
  registryCosts: new Map<string, Model<Api>["cost"]>(),
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    modelProvider: { findUnique: vi.fn(), findMany: vi.fn() },
    standardModel: { findMany: vi.fn(async () => dbRows) },
  },
}));

vi.mock("../lib/encryption", () => ({ decryptKey: vi.fn() }));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
  const realGetModel = actual.getModel as (provider: string, id: string) => Model<Api> | undefined;
  return {
    ...actual,
    getModel: (provider: string, id: string) => {
      const model = realGetModel(provider, id);
      const cost = registryCosts.get(`${provider}/${id}`);
      return model && cost ? { ...model, cost } : model;
    },
  };
});

import { calculateCost } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { resolvePiModel, type ProviderModelConfig } from "../model-resolver.ts";
import { ADAPTER_MODELS, isDecisionModelId } from "../llm-providers.ts";
import { priceReportedCall } from "../model-pricing/lookup.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };

type Rates = Record<string, number | null | undefined>;
type CatalogueRow = {
  modelName: string;
  matchPattern: string;
  regionalPremium?: number;
  longContext?: { thresholdTokens: number; prices: Rates } | null;
  prices: Rates;
};
const catalogue = standardModels as CatalogueRow[];
const row = (modelName: string) => catalogue.find((r) => r.modelName === modelName)!;
const priceRows = (rates: Rates | undefined, suffix = "") =>
  Object.entries(rates ?? {}).flatMap(([usageType, price]) =>
    price == null ? [] : [{ usageType: `${usageType}${suffix}`, price }],
  );
for (const r of catalogue) {
  dbRows.push({
    modelName: r.modelName,
    matchPattern: r.matchPattern,
    regionalPremium: r.regionalPremium ?? null,
    longContextThreshold: r.longContext?.thresholdTokens ?? null,
    prices: [...priceRows(r.prices), ...priceRows(r.longContext?.prices, "_long")],
  });
}

const ZEROS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const CALL = { input: 10_000, output: 2_000, cacheRead: 5_000, cacheWrite: 1_000 };
type Counts = typeof CALL;

const byok = (adapter: string): ProviderModelConfig => ({
  adapter,
  key: "test-key",
  baseUrl: null,
  config: null,
});

/** One call as an agent or detector run records it: pi-ai's streamed total, kept when positive, else the price file. */
async function priceCall(
  model: Model<Api>,
  counts: Counts,
): Promise<{ streamed: number; recorded: number }> {
  const usage = {
    ...counts,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const streamed = calculateCost(model, usage).total;
  return { streamed, recorded: await priceReportedCall(model.id, { ...counts, cost: streamed }) };
}

function catalogueCost(modelName: string, counts: Counts): number {
  const p = row(modelName).prices;
  return (
    counts.input * (p.input ?? 0) +
    counts.output * (p.output ?? 0) +
    counts.cacheRead * (p.cacheRead ?? 0) +
    counts.cacheWrite * (p.cacheWrite ?? 0)
  );
}

describe("BYOK run cost", () => {
  afterEach(() => registryCosts.clear());

  it("records a BYOK call at the catalogue rate when pi-ai's registry rate differs", async () => {
    registryCosts.set("anthropic/claude-sonnet-4-6", {
      input: 2,
      output: 8,
      cacheRead: 0.2,
      cacheWrite: 2.5,
    });
    const model = resolvePiModel("claude-sonnet-4-6", byok("anthropic"));
    const { streamed, recorded } = await priceCall(model, CALL);
    const expected = catalogueCost("claude-sonnet-4-6", CALL);
    // The streamed total is already the row's cost: the live estimate in the
    // chat matches, and the stored cost does not depend on the price table.
    expect(streamed).toBeCloseTo(expected, 12);
    expect(recorded).toBeCloseTo(expected, 12);
  });

  it("leaves hosted models on pi-ai's rates", () => {
    const drifted = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 };
    registryCosts.set("anthropic/claude-sonnet-4-6", drifted);
    expect(resolvePiModel("claude-sonnet-4-6", null).cost).toEqual(drifted);
  });

  it("streams and records every listed BYOK model with a catalogue row at the price-file cost", async () => {
    for (const [adapter, models] of Object.entries(ADAPTER_MODELS)) {
      for (const { id } of models ?? []) {
        if (isDecisionModelId(id) || !catalogue.some((r) => r.modelName === id)) continue;
        const { streamed, recorded } = await priceCall(resolvePiModel(id, byok(adapter)), CALL);
        const priceFile = await priceReportedCall(id, { ...CALL, cost: 0 });
        expect(recorded, `${adapter}/${id}`).toBeCloseTo(priceFile, 12);
        // A long-context row streams 0 and is priced per call from the price file.
        if (!row(id).longContext) {
          expect(streamed, `${adapter}/${id}`).toBeCloseTo(priceFile, 12);
        }
      }
    }
  });

  it("keeps pi-ai's rates for a BYOK model with no catalogue row", async () => {
    const id = "claude-3-7-sonnet-20250219";
    const registry = (getModel as (p: string, i: string) => Model<Api> | undefined)(
      "anthropic",
      id,
    );
    expect(registry?.cost.input).toBeGreaterThan(0);
    expect(catalogue.some((r) => r.modelName === id)).toBe(false);

    const model = resolvePiModel(id, byok("anthropic"));
    expect(model.cost).toEqual(registry!.cost);
    const { input, output, cacheRead, cacheWrite } = registry!.cost;
    expect((await priceCall(model, CALL)).recorded).toBeCloseTo(
      (CALL.input * input +
        CALL.output * output +
        CALL.cacheRead * cacheRead +
        CALL.cacheWrite * cacheWrite) /
        1_000_000,
      12,
    );
  });

  it("prices a long BYOK prompt on the catalogue's long card", async () => {
    const model = resolvePiModel("gpt-5.6-sol", byok("openai"));
    expect(model.cost).toEqual(ZEROS);
    const long = row("gpt-5.6-sol").longContext!.prices;
    const counts = { input: 300_000, output: 1_000, cacheRead: 0, cacheWrite: 0 };
    expect((await priceCall(model, counts)).recorded).toBeCloseTo(
      counts.input * long.input! + counts.output * long.output!,
      12,
    );
  });

  // xAI bills the long rate once a prompt reaches 200K tokens, Google only over 200K.
  // Only the recorded cost is asserted, not the rates the resolver streams.
  const boundary: [adapter: string, id: string, prompt: number, long: boolean][] = [
    ["xai", "grok-4.7", 199_999, false],
    ["xai", "grok-4.7", 200_000, true],
    ["xai", "grok-4.7", 200_001, true],
    ["google", "gemini-3.1-pro-preview", 199_999, false],
    ["google", "gemini-3.1-pro-preview", 200_000, false],
    ["google", "gemini-3.1-pro-preview", 200_001, true],
  ];
  it.each(boundary)(
    "records a BYOK %s/%s prompt of %i tokens on the long card: %s",
    async (adapter, id, prompt, long) => {
      const card = long ? row(id).longContext!.prices : row(id).prices;
      const counts = { input: prompt, output: 1_000, cacheRead: 0, cacheWrite: 0 };
      const { recorded } = await priceCall(resolvePiModel(id, byok(adapter)), counts);
      expect(recorded).toBeCloseTo(prompt * card.input! + counts.output * card.output!, 12);
    },
  );
});

describe("BYOK run cost for a regional Bedrock profile row", () => {
  // A row named after a regional ID carries the global card plus regionalPremium.
  const KIMI = { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 };

  it.each([
    ["global.moonshotai.kimi-k3", 3, 15, 0.3, 3.75, 0.0045],
    ["us.moonshotai.kimi-k3", 3.3, 16.5, 0.33, 4.125, 0.00495],
    ["in.moonshotai.kimi-k3", 3.3, 16.5, 0.33, 4.125, 0.00495],
  ])(
    "streams and records %s at AWS's rate",
    async (id, input, output, cacheRead, cacheWrite, total) => {
      const model = resolvePiModel(id, byok("amazon-bedrock"));
      expect(model.cost.input).toBeCloseTo(input, 9);
      expect(model.cost.output).toBeCloseTo(output, 9);
      expect(model.cost.cacheRead).toBeCloseTo(cacheRead, 9);
      expect(model.cost.cacheWrite).toBeCloseTo(cacheWrite, 9);
      const { streamed, recorded } = await priceCall(model, KIMI);
      expect(streamed).toBeCloseTo(total, 12);
      expect(recorded).toBeCloseTo(total, 12);
    },
  );

  it("leaves a bare-name row with a regionalPremium unscaled", () => {
    const fable = row("claude-fable-5-2");
    expect(fable.regionalPremium).toBe(1.1);
    const model = resolvePiModel("claude-fable-5-2", byok("anthropic"));
    expect(model.cost.input).toBeCloseTo((fable.prices.input ?? 0) * 1e6, 9);
    expect(model.cost.output).toBeCloseTo((fable.prices.output ?? 0) * 1e6, 9);
  });
});

describe("BYOK run cost for matchPattern aliases", () => {
  it.each([
    ["anthropic", "anthropic/claude-haiku-5-5", "claude-haiku-5-5"],
    ["openai", "openai/gpt-5.6-sol", "gpt-5.6-sol"],
    ["google", "google/gemini-3.1-pro-preview", "gemini-3.1-pro-preview"],
    ["xai", "xai/grok-4.7", "grok-4.7"],
    ["xai", "grok-4.3-latest", "grok-4.3"],
  ])(
    "zeroes streamed rates for %s/%s and records the long-context card",
    async (adapter, alias, baseModel) => {
      const model = resolvePiModel(alias, byok(adapter));
      expect(model.cost).toEqual(ZEROS);

      const lc = row(baseModel).longContext!;
      const prompt = lc.thresholdTokens + 1;
      const counts = { input: prompt, output: 1_000, cacheRead: 0, cacheWrite: 0 };
      const { streamed, recorded } = await priceCall(model, counts);
      expect(streamed).toBe(0);
      expect(recorded).toBeCloseTo(
        prompt * (lc.prices.input ?? 0) + counts.output * (lc.prices.output ?? 0),
        12,
      );
    },
  );
});
