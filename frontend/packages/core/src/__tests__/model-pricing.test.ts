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
import { stripGatewayPrefixes } from "../model-pricing/lookup.ts";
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
        modelName: "claude-opus-4-7",
        matchPattern: "^claude-opus-4-7$",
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
    const pricing = await getModelPricing("claude-opus-4-7");
    expect(pricing).not.toBeNull();
    expect(pricing!.cacheWrite).toBe(0.00000625);
    expect(pricing!.cacheWrite1h).toBe(0.00001);
  });

  it("prices the 1-hour portion end-to-end via the async calculateCost", async () => {
    // 900 write: 600 @1h (-> cacheWrite1h), 300 remainder (-> cacheWrite).
    const cost = await calculateCost("claude-opus-4-7", 100, 0, 0, 900, 600);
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
// shadowed by whichever describe loaded the cache first.
async function loadWithCatalogue(rows: unknown[]) {
  vi.resetModules();
  vi.doMock("../lib/prisma", () => ({
    prisma: { standardModel: { findMany: vi.fn().mockResolvedValue(rows) } },
  }));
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
    ]);

    expect(await priceCall("gpt-5.6-sol", { input: 10, output: 0, cost: 0.01 })).toBeCloseTo(
      0.01,
      12,
    );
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

// The TypeScript mirror of TestResolutionIsOrderIndependent in
// tests/worker/tokens/test_pricing.py — the same guarantee has to hold on both
// paths or the two price the same id differently.
describe("getModelPricing — most specific entry wins", () => {
  // Both patterns match "claude-sonnet-4-6": the predecessor's optional version
  // tail subsumes its successors. Taking the first match made the answer depend
  // on row order, and the two runtimes did not agree on that order. Ranking by
  // specificity removes the dependency instead of pinning the order.
  const OVERLAPPING = [
    {
      modelName: "claude-sonnet-4-6",
      matchPattern: "(?i)^(anthropic\\/)?claude-sonnet-4-6$",
      prices: [{ usageType: "input", price: 0.000004 }],
    },
    {
      modelName: "claude-sonnet-4",
      matchPattern: "(?i)^(anthropic\\/)?claude-sonnet-4(-\\d+)?$",
      prices: [{ usageType: "input", price: 0.000003 }],
    },
  ];

  it("asks the database for a deterministic order", async () => {
    vi.resetModules();
    const findMany = vi.fn().mockResolvedValue(OVERLAPPING);
    vi.doMock("../lib/prisma", () => ({ prisma: { standardModel: { findMany } } }));
    const { getModelPricing: lookup } = await import("../model-pricing/lookup.ts");

    await lookup("claude-sonnet-4-6");

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { modelName: "asc" } }),
    );
  });

  // Both row orders, because either one alone proves nothing: the predecessor-first
  // order is what the ordered query produces, and the successor-first order is what
  // the catalogue file happens to hold, which is the order that hides the bug.
  it.each([
    ["successor first", OVERLAPPING],
    ["predecessor first", [...OVERLAPPING].reverse()],
  ])("resolves the successor to its own entry with rows %s", async (_label, rows) => {
    const { getModelPricing: lookup } = await loadWithCatalogue(rows);
    const price = await lookup("anthropic/claude-sonnet-4-6");
    expect(price?.input).toBe(0.000004);
  });

  it("still resolves the predecessor to itself", async () => {
    // Ranking must not drag every id onto the longest pattern that happens to
    // match it — the predecessor is the most specific entry for its own id.
    const { getModelPricing: lookup } = await loadWithCatalogue(OVERLAPPING);
    const price = await lookup("anthropic/claude-sonnet-4");
    expect(price?.input).toBe(0.000003);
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

// Every catalogue pattern hand-encodes the gateway prefixes it tolerates, so
// coverage drifted between siblings and no entry accepted the router prefixes real
// deployments emit — cost silently resolved to $0. The fixture below keeps
// the catalogue shape: it accepts `anthropic/` in-pattern and nothing else.
describe("getModelPricing — gateway/router prefixes", () => {
  const CANONICAL = "claude-opus-4-7";
  const CATALOGUE_ROW = {
    modelName: CANONICAL,
    matchPattern: "(?i)^(anthropic\\/|us\\.anthropic\\.)?claude-opus-4-7(-v\\d+:\\d+)?$",
    prices: [
      { usageType: "input", price: 0.000005 },
      { usageType: "output", price: 0.000025 },
    ],
  };

  it.each([
    "openrouter/anthropic/claude-opus-4-7",
    "litellm/anthropic/claude-opus-4-7",
    "vertex_ai/claude-opus-4-7",
    "bedrock/us.anthropic.claude-opus-4-7",
    "portkey/claude-opus-4-7",
  ])("prices %s like the bare model", async (modelId) => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    const canonical = await lookup(CANONICAL);
    expect(await lookup(modelId)).toEqual(canonical);
  });

  it("leaves an id that already matched in-pattern untouched", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    const canonical = await lookup(CANONICAL);
    expect(await lookup("anthropic/claude-opus-4-7")).toEqual(canonical);
  });

  it("does not manufacture a match for an unknown model behind a gateway", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([CATALOGUE_ROW]);
    expect(await lookup("openrouter/acme/not-a-real-model")).toBeNull();
  });
});

describe("stripGatewayPrefixes", () => {
  it.each([
    ["openrouter/anthropic/claude-opus-4-8", "claude-opus-4-8"],
    ["litellm/openai/gpt-5", "gpt-5"],
    ["VERTEX_AI/gemini-2.5-pro", "gemini-2.5-pro"],
    ["azure/gpt-5.4", "gpt-5.4"],
  ])("strips %s", (modelId, expected) => {
    expect(stripGatewayPrefixes(modelId)).toBe(expected);
  });

  it.each([
    "gpt-5",
    "my-org/gpt-5",
    "ft:gpt-4o:acme/custom",
    "us.anthropic.claude-opus-4-8-v1:0",
    "openai/", // a bare prefix is not a model id; leave it rather than empty it
  ])("leaves %s alone", (modelId) => {
    expect(stripGatewayPrefixes(modelId)).toBe(modelId);
  });

  it("terminates on a pathological id instead of walking every segment", () => {
    expect(stripGatewayPrefixes("openai/".repeat(50) + "gpt-5")).toBe(
      "openai/".repeat(47) + "gpt-5",
    );
  });
});
