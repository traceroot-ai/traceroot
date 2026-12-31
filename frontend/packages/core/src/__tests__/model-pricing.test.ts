import { beforeEach, describe, expect, it, vi } from "vitest";

// lookup.ts imports prisma at module load (registerCacheClear); mock it so the
// pricing path is testable without a generated client or DB.
vi.mock("../lib/prisma", () => ({
  prisma: { standardModel: { findMany: vi.fn() } },
}));

// Import via the package index so the public re-exports are covered too.
import {
  calculateCost,
  calculateCostFromPricing,
  getModelPricing,
  type ModelPricing,
} from "../model-pricing/index.ts";
import { prisma } from "../lib/prisma.ts";
import { REGIONAL_PREFIXES } from "../model-pricing/lookup.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };

// opus-4.x-shaped rates: cacheWrite is the 5-minute / default rate (1.25x input);
// cacheWrite1h = 2x input.
const CLAUDE: ModelPricing = {
  input: 0.000005,
  output: 0.000025,
  cacheRead: 0.0000005,
  cacheWrite: 0.00000625,
  cacheWrite1h: 0.00001,
  long: null,
};

describe("calculateCostFromPricing — cache-write 1-hour portion", () => {
  it("prices the 1-hour portion at its own rate", () => {
    // 900 write: 600 @1h, 300 remainder.
    const cost = calculateCostFromPricing(CLAUDE, 100, 0, 0, 900, 600);
    const expected = 100 * CLAUDE.input + 300 * 0.00000625 + 600 * 0.00001;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("prices the remainder at the combined cacheWrite rate", () => {
    // 1000 write: 200 @1h, 800 remainder.
    const cost = calculateCostFromPricing(CLAUDE, 0, 0, 0, 1000, 200);
    const expected = 200 * 0.00001 + 800 * 0.00000625;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("is identical to the combined rate when no 1-hour portion is supplied", () => {
    const cost = calculateCostFromPricing(CLAUDE, 100, 0, 0, 900);
    const expected = 100 * CLAUDE.input + 900 * 0.00000625;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("falls back to cacheWrite when the 1-hour rate is null", () => {
    const noTtl: ModelPricing = { ...CLAUDE, cacheWrite1h: null };
    const cost = calculateCostFromPricing(noTtl, 0, 0, 0, 500, 150);
    expect(cost).toBeCloseTo(500 * 0.00000625, 12); // whole write total at cacheWrite
  });

  it("falls back to cacheWrite when the 1-hour rate is 0 (|| parity with the worker)", () => {
    const zeroRate: ModelPricing = { ...CLAUDE, cacheWrite1h: 0 };
    const cost = calculateCostFromPricing(zeroRate, 0, 0, 0, 100, 40);
    expect(cost).toBeCloseTo(100 * 0.00000625, 12); // 40 @1h -> cacheWrite, 60 remainder
  });

  it("caps an over-reported 1-hour portion to the write total", () => {
    // 1h=180 > 100 -> capped to 100 @1h, 0 remainder.
    const cost = calculateCostFromPricing(CLAUDE, 0, 0, 0, 100, 180);
    const expected = 100 * 0.00001;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("matches the original formula for a plain (no-cache) span", () => {
    const cost = calculateCostFromPricing(CLAUDE, 1000, 500);
    expect(cost).toBeCloseTo(1000 * CLAUDE.input + 500 * CLAUDE.output, 12);
  });

  it("prices cache reads at the cacheRead rate", () => {
    const cost = calculateCostFromPricing(CLAUDE, 0, 0, 1000);
    expect(cost).toBeCloseTo(1000 * CLAUDE.cacheRead!, 12);
  });

  it("clamps negative counts to zero (mirrors the worker)", () => {
    const cost = calculateCostFromPricing(CLAUDE, -100, -50, -10, -900, -1);
    expect(cost).toBe(0);
  });
});

describe("getModelPricing + calculateCost (prisma-backed)", () => {
  beforeEach(() => {
    (prisma.standardModel.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        modelName: "opus-in-table-only",
        matchPattern: "^opus-in-table-only$",
        prices: [
          { usageType: "input", price: 0.000005 },
          { usageType: "output", price: 0.000025 },
          { usageType: "cacheRead", price: 0.0000005 },
          { usageType: "cacheWrite", price: 0.00000625 },
          { usageType: "cacheWrite1h", price: 0.00001 },
        ],
      },
    ]);
  });

  it("loads the 1h cache rate from the price table", async () => {
    const pricing = await getModelPricing("opus-in-table-only");
    expect(pricing).not.toBeNull();
    expect(pricing!.cacheWrite).toBe(0.00000625);
    expect(pricing!.cacheWrite1h).toBe(0.00001);
  });

  it("prices the 1-hour portion end-to-end via the async calculateCost", async () => {
    // 900 write: 600 @1h (-> cacheWrite1h), 300 remainder (-> cacheWrite).
    const cost = await calculateCost("opus-in-table-only", 100, 0, 0, 900, 600);
    const expected = 100 * 0.000005 + 300 * 0.00000625 + 600 * 0.00001;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("returns 0 when the model is not in the pricing table", async () => {
    const cost = await calculateCost("totally-unknown-model-2099", 100, 50);
    expect(cost).toBe(0);
  });
});

// lookup.ts caches the price table in module scope for the process lifetime, so a
// fresh catalogue needs a fresh module instance — otherwise these fixtures are
// shadowed by whichever describe loaded the cache first. The shipped price file is
// searched before the table, so it is emptied here: these rows are the whole catalogue.
async function loadWithCatalogue(rows: unknown[]) {
  vi.resetModules();
  vi.doMock("../lib/prisma", () => ({
    prisma: { standardModel: { findMany: vi.fn().mockResolvedValue(rows) } },
  }));
  vi.doMock("../standard-model-prices.json", () => ({ default: [] }));
  return import("../model-pricing/lookup.ts");
}

// The catalogue authors matchPattern for the Python worker, so every one of the 92
// entries in standard-model-prices.json begins with the PCRE inline flag `(?i)`.
// JavaScript's RegExp rejects that prefix, so these fixtures use the real catalogue
// shape — an `(?i)`-less fixture passes even when the fallback is entirely dead.
describe("getModelPricing — regex fallback over catalogue-shaped patterns", () => {
  const CANONICAL = "claude-opus-4-7";
  // Verbatim catalogue shape: leading (?i), optional provider prefix, optional
  // Bedrock region/version decoration.
  const CATALOGUE_ROW = {
    modelName: CANONICAL,
    matchPattern: "(?i)^(anthropic\\/|us\\.anthropic\\.)?claude-opus-4-7(-v\\d+:\\d+)?$",
    prices: [
      { usageType: "input", price: 0.000005 },
      { usageType: "output", price: 0.000025 },
      { usageType: "cacheRead", price: 0.0000005 },
      { usageType: "cacheWrite", price: 0.00000625 },
      { usageType: "cacheWrite1h", price: 0.00001 },
    ],
  };

  it("resolves a provider-prefixed alias to the canonical price", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    const canonical = await lookup(CANONICAL);
    const aliased = await lookup("anthropic/claude-opus-4-7");
    expect(aliased).not.toBeNull();
    expect(aliased).toEqual(canonical);
  });

  it("resolves a Bedrock-style alias to the canonical price", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    const canonical = await lookup(CANONICAL);
    const aliased = await lookup("us.anthropic.claude-opus-4-7-v1:0");
    expect(aliased).not.toBeNull();
    expect(aliased).toEqual(canonical);
  });

  it("matches case-insensitively, the behaviour the inline (?i) intended", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    expect(await lookup("Anthropic/Claude-Opus-4-7")).not.toBeNull();
  });

  it("still returns null for a model the pattern genuinely does not cover", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    expect(await lookup("anthropic/claude-sonnet-9")).toBeNull();
  });

  // DeepSeek renamed Flash to `deepseek-flash`
  const FLASH_ROW = {
    modelName: "deepseek-v4-flash",
    matchPattern:
      "(?i)^(deepseek\\/)?(deepseek-flash|deepseek-v4-flash|deepseek-chat|deepseek-reasoner)(-[\\d-]+)?$",
    prices: [
      { usageType: "input", price: 0.00000015 },
      { usageType: "output", price: 0.0000006 },
    ],
  };

  it("resolves deepseek-flash to the Flash row's price", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([FLASH_ROW]);
    const canonical = await lookup("deepseek-v4-flash");
    const aliased = await lookup("deepseek-flash");
    expect(aliased).not.toBeNull();
    expect(aliased).toEqual(canonical);
  });

  // Verbatim catalogue shape for the 5.5 row: Bedrock's global profile and
  // OpenRouter's dotted id (#2937).
  const CLAUDE_5_5 = "claude-opus-5-5";
  const CLAUDE_5_5_ROW = {
    modelName: CLAUDE_5_5,
    matchPattern: "(?i)^(anthropic[/.]|global\\.anthropic\\.)?claude-opus-5[.-]5$",
    prices: [
      { usageType: "input", price: 0.000004 },
      { usageType: "output", price: 0.00002 },
    ],
  };

  it("resolves Claude 5.5 Bedrock inference-profile and OpenRouter ids", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CLAUDE_5_5_ROW]);
    const canonical = await lookup(CLAUDE_5_5);
    expect(await lookup("global.anthropic.claude-opus-5-5")).toEqual(canonical);
    expect(await lookup("anthropic/claude-opus-5.5")).toEqual(canonical);
    expect(await lookup("us.anthropic.claude-opus-5-5")).toBeNull();
  });
});

describe("getModelPricing — Bedrock regional premium", () => {
  const row = {
    modelName: "claude-sonnet-4-6",
    matchPattern:
      "(?i)^(claude-sonnet-4-6|(eu\\.|us\\.|apac\\.|global\\.|jp\\.|au\\.|in\\.)anthropic\\.claude-sonnet-4-6)$",
    regionalPremium: 1.1,
    prices: [
      { usageType: "input", price: 0.000003 },
      { usageType: "output", price: 0.000015 },
      { usageType: "cacheRead", price: 0.0000003 },
      { usageType: "cacheWrite", price: 0.00000375 },
      { usageType: "cacheWrite1h", price: 0.000006 },
    ],
  };

  it("prices a regional profile at 1.1x and leaves global and the bare id on the card", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([row]);
    const global = await lookup("global.anthropic.claude-sonnet-4-6");
    const bare = await lookup("claude-sonnet-4-6");
    const regional = await lookup("jp.anthropic.claude-sonnet-4-6");
    expect(global?.input).toBeCloseTo(0.000003, 12);
    expect(bare?.input).toBeCloseTo(0.000003, 12);
    expect(regional?.input).toBeCloseTo(0.0000033, 12);
    expect(regional?.output).toBeCloseTo(0.0000165, 12);
    expect(regional?.cacheRead).toBeCloseTo(0.00000033, 12);
    expect(regional?.cacheWrite).toBeCloseTo(0.000004125, 12);
    expect(regional?.cacheWrite1h).toBeCloseTo(0.0000066, 12);
  });

  it("prices an inference profile ARN as the profile ID it ends with", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([row]);
    const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/";
    for (const id of ["us.anthropic.claude-sonnet-4-6", "global.anthropic.claude-sonnet-4-6"]) {
      const byId = await lookup(id);
      expect(byId).not.toBeNull();
      expect(await lookup(arn + id)).toEqual(byId);
    }
  });

  it("prices an inference profile ARN with an empty region or account", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([row]);
    const id = "us.anthropic.claude-sonnet-4-6";
    const byId = await lookup(id);
    expect(byId).not.toBeNull();
    for (const scope of ["us-east-1:", ":123456789012", ":"]) {
      expect(await lookup(`arn:aws:bedrock:${scope}:inference-profile/${id}`)).toEqual(byId);
    }
  });

  it("leaves an application inference profile ARN unpriced", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([row]);
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    expect(await lookup(arn)).toBeNull();
  });

  it("treats a cleared premium of 0 as the base rate", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([{ ...row, regionalPremium: 0 }]);
    const regional = await lookup("jp.anthropic.claude-sonnet-4-6");
    expect(regional?.input).toBeCloseTo(0.000003, 12);
    expect(regional?.output).toBeCloseTo(0.000015, 12);
  });
});

describe("regional prefix list", () => {
  it("matches every region prefix in the catalogue and leaves global off the premium", () => {
    const group = /\(((?:[a-z]+\\\.\|)+[a-z]+\\\.)\)/g;
    const allowed = new Set<string>([...REGIONAL_PREFIXES, "global"]);
    const seen = new Set<string>();
    for (const entry of standardModels) {
      for (const match of entry.matchPattern.matchAll(group)) {
        for (const part of match[1].split("|")) {
          const prefix = part.replace(/\\\./g, "");
          expect(allowed.has(prefix)).toBe(true);
          if (prefix !== "global") seen.add(prefix);
        }
      }
    }
    expect([...seen].sort()).toEqual([...REGIONAL_PREFIXES].sort());
  });
});

describe("calculateCostFromPricing — long context", () => {
  const longPrices = {
    input: 0.0000005,
    output: 0.0000025,
    cacheRead: 0.00000005,
    cacheWrite: 0.000000625,
    cacheWrite1h: 0.000001,
  };
  const haiku: ModelPricing = {
    input: 0.0000001,
    output: 0.0000005,
    cacheRead: 0.00000001,
    cacheWrite: 0.000000125,
    cacheWrite1h: 0.0000002,
    long: { threshold: 100_000, prices: longPrices },
  };

  it("stays on the short card at the threshold and switches one token past it", () => {
    expect(calculateCostFromPricing(haiku, 100_000, 0)).toBeCloseTo(100_000 * 0.0000001, 12);
    expect(calculateCostFromPricing(haiku, 100_001, 0)).toBeCloseTo(100_001 * 0.0000005, 12);
  });

  it("counts cache read toward the prompt length", () => {
    expect(calculateCostFromPricing(haiku, 90_000, 0, 10_001, 0)).toBeCloseTo(
      90_000 * 0.0000005 + 10_001 * 0.00000005,
      12,
    );
  });

  it("counts cache write toward the prompt length and prices those writes on the long card", () => {
    expect(calculateCostFromPricing(haiku, 90_000, 0, 0, 10_001)).toBeCloseTo(
      90_000 * 0.0000005 + 10_001 * 0.000000625,
      12,
    );
  });

  it("uses a long rate of 0 instead of falling back to the short rate", () => {
    const free: ModelPricing = {
      ...haiku,
      long: { threshold: 0, prices: { ...longPrices, input: 0, output: 0 } },
    };
    expect(calculateCostFromPricing(free, 11, 1)).toBeCloseTo(0, 12);
  });

  it("keeps the short rate for a category the long card does not set", () => {
    const partial: ModelPricing = {
      input: 0.0000001,
      output: 0.0000005,
      cacheRead: null,
      cacheWrite: 0.000000125,
      cacheWrite1h: null,
      long: {
        threshold: 10,
        prices: {
          input: null,
          output: null,
          cacheRead: null,
          cacheWrite: null,
          cacheWrite1h: null,
        },
      },
    };
    // Over the threshold, with no long rates at all. Every category stays short,
    // and a missing cache-read rate contributes nothing.
    const cost = calculateCostFromPricing(partial, 11, 1, 4, 2);
    expect(cost).toBeCloseTo(11 * 0.0000001 + 1 * 0.0000005 + 2 * 0.000000125, 12);
  });
});

describe("getModelPricing — long rows", () => {
  it("reads the *_long rows into the long card, including an explicit 0", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([
      {
        modelName: "claude-haiku-5-5",
        matchPattern: "(?i)^claude-haiku-5-5$",
        longContextThreshold: 100_000,
        prices: [
          { usageType: "input", price: 0.0000001 },
          { usageType: "output", price: 0.0000005 },
          { usageType: "input_long", price: 0.0000005 },
          { usageType: "output_long", price: 0.0000025 },
          { usageType: "cacheWrite_long", price: 0 },
        ],
      },
    ]);
    const pricing = await lookup("claude-haiku-5-5");
    expect(pricing?.long).toEqual({
      threshold: 100_000,
      prices: {
        input: 0.0000005,
        output: 0.0000025,
        cacheRead: null,
        cacheWrite: 0,
        cacheWrite1h: null,
      },
    });
  });

  it("prices a zero-cost 300K gpt-5.6-sol call on the long card and keeps a positive reported cost", async () => {
    const { priceReportedCall: priceCall } = await loadWithCatalogue([
      {
        modelName: "gpt-5.6-sol",
        matchPattern: "(?i)^gpt-5\\.6-sol$",
        longContextThreshold: 272_000,
        prices: [
          { usageType: "input", price: 0.000004 },
          { usageType: "output", price: 0.00002 },
          { usageType: "input_long", price: 0.000008 },
          { usageType: "output_long", price: 0.00003 },
        ],
      },
      {
        modelName: "table-only-model",
        matchPattern: "(?i)^table-only-model$",
        prices: [{ usageType: "input", price: 0.0000025 }],
      },
    ]);

    // A model the shipped price file has no long-context card for keeps its total.
    const reported = { input: 10, output: 0, cost: 0.01 };
    expect(await priceCall("table-only-model", reported)).toBeCloseTo(0.01, 12);
    expect(await priceCall("gpt-5.6-sol", { input: 272_000, output: 0, cost: 0 })).toBeCloseTo(
      272_000 * 0.000004,
      12,
    );
    expect(await priceCall("gpt-5.6-sol", { input: 300_000, output: 0, cost: 0 })).toBeCloseTo(
      300_000 * 0.000008,
      12,
    );
  });

  it("prices output and cache on the long card", async () => {
    const { priceReportedCall: priceCall } = await loadWithCatalogue([
      {
        modelName: "gpt-5.6-sol",
        matchPattern: "(?i)^gpt-5\\.6-sol$",
        longContextThreshold: 272_000,
        prices: [
          { usageType: "input", price: 0.000005 },
          { usageType: "output", price: 0.00003 },
          { usageType: "cacheRead", price: 0.0000005 },
          { usageType: "cacheWrite", price: 0.00000625 },
          { usageType: "cacheWrite1h", price: 0.0000125 },
          { usageType: "input_long", price: 0.00001 },
          { usageType: "output_long", price: 0.000045 },
          { usageType: "cacheRead_long", price: 0.000001 },
          { usageType: "cacheWrite_long", price: 0.0000125 },
          { usageType: "cacheWrite1h_long", price: 0.000025 },
        ],
      },
    ]);

    // 300k uncached + 2k read + 1k write is past 272k. Of the 1k write, 400 is
    // the 1-hour portion. Dropping output, cache, or the 1-hour rate changes
    // this total.
    expect(
      await priceCall("gpt-5.6-sol", {
        input: 300_000,
        output: 1_000,
        cacheRead: 2_000,
        cacheWrite: 1_000,
        cacheWrite1h: 400,
        cost: 0,
      }),
    ).toBeCloseTo(
      300_000 * 0.00001 + 1_000 * 0.000045 + 2_000 * 0.000001 + 600 * 0.0000125 + 400 * 0.000025,
      12,
    );
  });

  it("applies the regional premium to a long prompt", async () => {
    const { getModelPricing: lookup, calculateCostFromPricing: price } = await loadWithCatalogue([
      {
        modelName: "claude-haiku-5-5",
        matchPattern: "(?i)^(jp\\.)?anthropic\\.claude-haiku-5-5$",
        regionalPremium: 1.1,
        longContextThreshold: 100_000,
        prices: [
          { usageType: "input", price: 1e-7 },
          { usageType: "output", price: 5e-7 },
          { usageType: "input_long", price: 5e-7 },
          { usageType: "output_long", price: 2.5e-6 },
        ],
      },
    ]);
    const pricing = await lookup("jp.anthropic.claude-haiku-5-5");
    expect(pricing?.input).toBeCloseTo(1.1e-7, 12);
    expect(pricing?.long?.threshold).toBe(100_000);
    expect(pricing?.long?.prices.input).toBeCloseTo(5.5e-7, 12);
    expect(price(pricing!, 100_001, 0)).toBeCloseTo(100_001 * 5.5e-7, 12);
  });
});

describe("getModelPricing — OpenAI service-tier rows", () => {
  const TIERED = [
    {
      modelName: "gpt-5.6-sol",
      matchPattern: "(?i)^(us\\.openai\\.)?gpt-5\\.6-sol$",
      regionalPremium: 1.1,
      longContextThreshold: 272_000,
      prices: [
        { usageType: "input", price: 0.000005 },
        { usageType: "output", price: 0.00003 },
        { usageType: "cacheRead", price: 0.0000005 },
        { usageType: "inputPriority", price: 0.00001 },
        { usageType: "outputFlex", price: 0.000015 },
        { usageType: "input_long", price: 0.00001 },
        { usageType: "inputPriority_long", price: 0.00002 },
      ],
    },
  ];

  it("keeps the Standard card when no tier is given", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue(TIERED);
    const pricing = await lookup("gpt-5.6-sol");
    expect(pricing?.input).toBe(0.000005);
    expect(pricing?.output).toBe(0.00003);
    expect(pricing?.long?.prices.input).toBe(0.00001);
  });

  it("uses a tier's rate where the row lists one and Standard elsewhere, short and long", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue(TIERED);
    const fast = await lookup("gpt-5.6-sol", "priority");
    expect(fast?.input).toBe(0.00001);
    expect(fast?.output).toBe(0.00003);
    expect(fast?.cacheRead).toBe(0.0000005);
    expect(fast?.long?.prices.input).toBe(0.00002);
    const flex = await lookup("gpt-5.6-sol", "flex");
    expect(flex?.input).toBe(0.000005);
    expect(flex?.output).toBe(0.000015);
    expect(flex?.long?.prices.input).toBe(0.00001);
  });

  it("applies the regional premium on top of the tier's rate", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue(TIERED);
    expect((await lookup("us.openai.gpt-5.6-sol", "priority"))?.input).toBeCloseTo(0.000011, 15);
  });
});

describe("priceReportedCall — OpenAI service tier", () => {
  type Rates = Record<string, number | null | undefined>;
  // A shipped row as syncStandardPrices stores it.
  function storedRow(modelName: string) {
    const row = (
      standardModels as Array<{
        modelName: string;
        matchPattern: string;
        regionalPremium?: number | null;
        longContext?: { thresholdTokens: number; prices: Rates } | null;
        prices: Rates;
      }>
    ).find((entry) => entry.modelName === modelName)!;
    const priced = (rates: Rates | undefined, suffix: string) =>
      Object.entries(rates ?? {}).flatMap(([usageType, price]) =>
        price == null ? [] : [{ usageType: `${usageType}${suffix}`, price }],
      );
    return {
      modelName,
      matchPattern: row.matchPattern,
      regionalPremium: row.regionalPremium ?? null,
      longContextThreshold: row.longContext?.thresholdTokens ?? null,
      prices: [...priced(row.prices, ""), ...priced(row.longContext?.prices, "_long")],
    };
  }

  // The table holds the shipped rows, and the shipped file stays as built (another
  // describe's loader may have replaced it).
  async function loadShipped(...modelNames: string[]) {
    vi.resetModules();
    vi.doUnmock("../standard-model-prices.json");
    vi.doMock("../lib/prisma", () => ({
      prisma: {
        standardModel: { findMany: vi.fn().mockResolvedValue(modelNames.map(storedRow)) },
      },
    }));
    return import("../model-pricing/lookup.ts");
  }

  // pi-ai streams these rows on their short Standard card (gpt-5.4: $2.50 per 1M
  // input), times the served tier's factor: 2 for priority (2.5 on gpt-5.5), 0.5 for flex.
  it("reads the tier from the streamed total and prices it from the price file", async () => {
    const { priceReportedCall: priceCall } = await loadShipped("gpt-5.4", "gpt-5.5");
    const call = { input: 100_000, output: 0 };
    expect(await priceCall("gpt-5.4", { ...call, cost: 0.25 })).toBeCloseTo(0.25, 12);
    expect(await priceCall("gpt-5.4", { ...call, cost: 0.5 })).toBeCloseTo(0.5, 12);
    expect(await priceCall("gpt-5.4", { ...call, cost: 0.125 })).toBeCloseTo(0.125, 12);
    expect(await priceCall("gpt-5.5", { ...call, cost: 1.25 })).toBeCloseTo(1.25, 12);
    // Any other factor is not a tier: Standard. The reported total is not kept.
    expect(await priceCall("gpt-5.4", { ...call, cost: 0.3 })).toBeCloseTo(0.25, 12);
    expect(await priceCall("gpt-5.4", { input: 10, output: 0, cost: 0.01 })).toBeCloseTo(
      10 * 0.0000025,
      12,
    );
    // The tier's own rate, not the factor: Flex cache reads are $0.13 per 1M, not $0.125.
    const reads = { input: 0, output: 0, cacheRead: 100_000 };
    expect(await priceCall("gpt-5.4", { ...reads, cost: 0.0125 })).toBeCloseTo(0.013, 12);
  });

  it("uses the tier's long card past the threshold, else long Standard", async () => {
    const { priceReportedCall: priceCall } = await loadShipped("gpt-5.4");
    const call = { input: 300_000, output: 0 };
    const shortStandard = 300_000 * 0.0000025;
    expect(await priceCall("gpt-5.4", { ...call, cost: shortStandard })).toBeCloseTo(1.5, 12);
    // gpt-5.4 lists no long Fast rate, so Fast past 272K is long Standard.
    expect(await priceCall("gpt-5.4", { ...call, cost: shortStandard * 2 })).toBeCloseTo(1.5, 12);
    expect(await priceCall("gpt-5.4", { ...call, cost: shortStandard * 0.5 })).toBeCloseTo(
      0.75,
      12,
    );
  });

  // us.openai.gpt-5.4 is 10% over the gpt-5.4 card. The premium applies on top of a
  // tier passed in, short and long. The id's calls are priced from gpt-5.4's row, as
  // any id its pattern matches: Bedrock streams no OpenAI tier factor, so Standard.
  it("applies the regional premium on top of the tier's rates", async () => {
    const { calculateCost: cost, priceReportedCall: priceCall } = await loadShipped("gpt-5.4");
    const regional = "us.openai.gpt-5.4";
    expect(await cost(regional, 100_000, 0, 0, 0, 0, "priority")).toBeCloseTo(0.55, 12);
    expect(await cost(regional, 100_000, 0, 60_000, 0, 0, "flex")).toBeCloseTo(
      (100_000 * 0.00000125 + 60_000 * 0.00000013) * 1.1,
      12,
    );
    expect(await cost(regional, 300_000, 0, 0, 0, 0, "flex")).toBeCloseTo(0.825, 12);
    expect(await priceCall(regional, { input: 100_000, output: 0, cost: 0.275 })).toBeCloseTo(
      0.275,
      12,
    );
    expect(await priceCall(regional, { input: 100_000, output: 0, cost: 0 })).toBeCloseTo(
      0.275,
      12,
    );
    // Past 272K, the long card times the premium, not the streamed short-card total.
    expect(await priceCall(regional, { input: 300_000, output: 0, cost: 0.825 })).toBeCloseTo(
      1.65,
      12,
    );
  });

  // pi-ai's factor is 2 for priority whatever the row's own Fast rate is: gpt-4o's Fast
  // input is 1.7 times Standard, gpt-4.1's 1.75 and gpt-5-mini's 1.8. A row with tier
  // rates but no long-context card is repriced from the price file once a tier is read.
  it("prices a short-card row's Fast call at the row's own Fast rates", async () => {
    const { priceReportedCall: priceCall } = await loadShipped("gpt-4o", "gpt-4.1", "gpt-5-mini");
    const call = { input: 100_000, output: 0 };
    expect(await priceCall("gpt-4o", { ...call, cost: 0.5 })).toBeCloseTo(0.425, 12);
    expect(await priceCall("gpt-4.1", { ...call, cost: 0.4 })).toBeCloseTo(0.35, 12);
    expect(await priceCall("gpt-5-mini", { ...call, cost: 0.05 })).toBeCloseTo(0.045, 12);
    // Standard, and a total that is no tier factor, keep the streamed figure.
    expect(await priceCall("gpt-4o", { ...call, cost: 0.25 })).toBeCloseTo(0.25, 12);
    expect(await priceCall("gpt-4o", { ...call, cost: 0.3 })).toBeCloseTo(0.3, 12);
    // A tier the row has no rates for is Standard, as the worker prices it.
    expect(await priceCall("gpt-4o", { ...call, cost: 0.125 })).toBeCloseTo(0.25, 12);
    // A row without tier rates keeps the streamed figure on every tier.
    expect(await priceCall("gpt-5-nano", { ...call, cost: 0.01 })).toBeCloseTo(0.01, 12);
  });

  // getModelPricing's rule: the exact name, else the row whose pattern matches.
  it("finds a dated snapshot's or a prefixed id's row by its pattern", async () => {
    const { priceReportedCall: priceCall } = await loadShipped("gpt-5.4", "gpt-4o");
    const dated = "gpt-5.4-2026-03-05";
    // The resolver streams gpt-5.4's short card for it (model-resolver.ts).
    expect(await priceCall(dated, { input: 100_000, output: 0, cost: 0.5 })).toBeCloseTo(0.5, 12);
    expect(await priceCall(dated, { input: 300_000, output: 0, cost: 0.375 })).toBeCloseTo(
      0.75,
      12,
    );
    expect(await priceCall(dated, { input: 300_000, output: 0, cost: 0.75 })).toBeCloseTo(1.5, 12);
    expect(await priceCall(dated, { input: 300_000, output: 0, cost: 0 })).toBeCloseTo(1.5, 12);
    // A positive short-card total on a prefixed id is repriced on the long card past 272K.
    expect(
      await priceCall("openai/gpt-5.4", { input: 300_000, output: 0, cost: 0.75 }),
    ).toBeCloseTo(1.5, 12);
    expect(
      await priceCall("gpt-4o-2024-08-06", { input: 100_000, output: 0, cost: 0.5 }),
    ).toBeCloseTo(0.425, 12);
  });

  // Every row streams its own short Standard card, and pi-ai's factor is one number per
  // tier (2 for priority, 2.5 on gpt-5.5, 0.5 for flex), so the factor read back names
  // the served tier on every row with tier rates, whatever that tier costs there.
  it("reads the served tier back on every row with tier rates", async () => {
    const rows = (
      standardModels as Array<{
        modelName: string;
        prices: Record<string, number | null | undefined>;
      }>
    ).filter((row) => Object.keys(row.prices).some((key) => /(Priority|Flex)$/.test(key)));
    expect(rows.length).toBeGreaterThan(30);
    const { priceReportedCall: priceCall } = await loadShipped(...rows.map((r) => r.modelName));
    const call = { input: 1_000, output: 200, cacheRead: 500 };
    for (const { modelName, prices } of rows) {
      const cost = (suffix: string) => {
        const rate = (key: string) => prices[`${key}${suffix}`] ?? prices[key] ?? 0;
        return (
          call.input * rate("input") +
          call.output * rate("output") +
          call.cacheRead * rate("cacheRead")
        );
      };
      const standard = cost("");
      const fastFactor = modelName === "gpt-5.5" ? 2.5 : 2;
      expect(await priceCall(modelName, { ...call, cost: standard }), modelName).toBeCloseTo(
        standard,
        12,
      );
      expect(
        await priceCall(modelName, { ...call, cost: standard * fastFactor }),
        `${modelName} priority`,
      ).toBeCloseTo(cost("Priority"), 12);
      expect(
        await priceCall(modelName, { ...call, cost: standard * 0.5 }),
        `${modelName} flex`,
      ).toBeCloseTo(cost("Flex"), 12);
    }
  });
});

describe("getModelPricing — uncompilable pattern", () => {
  it("reports the catalogue defect instead of failing silently", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { getModelPricing: lookup } = await loadWithCatalogue([
      {
        modelName: "broken-entry",
        matchPattern: "^(unclosed", // genuinely invalid in any flavour
        prices: [{ usageType: "input", price: 0.000005 }],
      },
    ]);

    // Does not throw; the bad entry is skipped and the defect is surfaced.
    expect(await lookup("anything")).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("broken-entry"), expect.anything());
    warn.mockRestore();
  });
});
