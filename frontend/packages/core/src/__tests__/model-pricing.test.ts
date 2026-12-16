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
