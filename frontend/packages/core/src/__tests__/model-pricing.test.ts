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
import { bedrockEndpointRegion, callEndpoint, REGIONAL_PREFIXES } from "../model-pricing/lookup.ts";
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

  it("treats a cleared premium of 0 as the base rate", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([{ ...row, regionalPremium: 0 }]);
    const regional = await lookup("jp.anthropic.claude-sonnet-4-6");
    expect(regional?.input).toBeCloseTo(0.000003, 12);
    expect(regional?.output).toBeCloseTo(0.000015, 12);
  });

  // Bedrock's in-region ids carry only the vendor, and AWS bills them like a regional
  // profile. A gateway's anthropic/ id is not Bedrock and stays on the card.
  const inRegionRow = {
    ...row,
    matchPattern: "(?i)^(anthropic[/.]|(us\\.|global\\.)anthropic\\.)?claude-sonnet-4-6$",
  };

  it("prices a Bedrock in-region id at 1.1x", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([inRegionRow]);
    const inRegion = await lookup("anthropic.claude-sonnet-4-6");
    const gateway = await lookup("anthropic/claude-sonnet-4-6");
    expect(inRegion?.input).toBeCloseTo(0.0000033, 12);
    expect(inRegion?.output).toBeCloseTo(0.0000165, 12);
    expect(inRegion?.cacheRead).toBeCloseTo(0.00000033, 12);
    expect(inRegion?.cacheWrite).toBeCloseTo(0.000004125, 12);
    expect(inRegion?.cacheWrite1h).toBeCloseTo(0.0000066, 12);
    expect(gateway?.input).toBeCloseTo(0.000003, 12);
  });

  it("keeps the card for an in-region id of a row with no premium", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue([
      { ...inRegionRow, regionalPremium: null },
    ]);
    const inRegion = await lookup("anthropic.claude-sonnet-4-6");
    expect(inRegion?.input).toBeCloseTo(0.000003, 12);
    expect(inRegion?.output).toBeCloseTo(0.000015, 12);
  });
});

describe("getModelPricing — Bedrock in-region ids in the real catalogue", () => {
  type Rates = Record<string, number | null | undefined>;
  type CatalogueRow = {
    modelName: string;
    matchPattern: string;
    regionalPremium?: number;
    longContext?: { thresholdTokens: number; prices: Rates } | null;
    prices: Rates;
  };
  const priceRows = (rates: Rates | undefined, suffix = "") =>
    Object.entries(rates ?? {}).flatMap(([usageType, price]) =>
      price == null ? [] : [{ usageType: `${usageType}${suffix}`, price }],
    );
  const dbRows = (standardModels as CatalogueRow[]).map((r) => ({
    modelName: r.modelName,
    matchPattern: r.matchPattern,
    regionalPremium: r.regionalPremium ?? null,
    longContextThreshold: r.longContext?.thresholdTokens ?? null,
    prices: [...priceRows(r.prices), ...priceRows(r.longContext?.prices, "_long")],
  }));

  // AWS's Bedrock Price List, us-east-1, in-region standard tier, USD per 1M tokens on
  // 2026-12-22: input, output, cache read, cache write.
  it.each([
    ["openai.gpt-6-sol", 2.2, 11.0, 0.22, 2.75],
    ["anthropic.claude-opus-4-6-v1", 5.5, 27.5, 0.55, 6.875],
    ["xai.grok-4.6", 2.2, 6.6, 0.55, null],
  ])("prices %s at AWS's in-region rates", async (modelId, input, output, read, write) => {
    const { getModelPricing: lookup } = await loadWithCatalogue(dbRows);
    const pricing = await lookup(modelId);
    expect(pricing?.input).toBeCloseTo(input / 1e6, 12);
    expect(pricing?.output).toBeCloseTo(output / 1e6, 12);
    expect(pricing?.cacheRead).toBeCloseTo(read / 1e6, 12);
    if (write == null) expect(pricing?.cacheWrite).toBeNull();
    else expect(pricing?.cacheWrite).toBeCloseTo(write / 1e6, 12);
  });

  it("keeps global ids on the card and leaves ids AWS does not confirm unpriced", async () => {
    const { getModelPricing: lookup } = await loadWithCatalogue(dbRows);
    expect((await lookup("global.openai.gpt-6-sol"))?.input).toBeCloseTo(2e-6, 12);
    expect(await lookup("openai.gpt-5.6-cyber")).toBeNull();
    expect(await lookup("xai.grok-4.3")).toBeNull();
  });

  // AWS's model cards (2026-12-23) list no in-region call for these: requests must name a
  // us. or global. profile.
  it.each([
    "anthropic.claude-mythos-5-1",
    "anthropic.claude-mythos-5-2",
    "anthropic.claude-opus-5-6",
    "anthropic.claude-sonnet-5-6",
    "xai.grok-4.7",
  ])("leaves %s unpriced", async (modelId) => {
    const { getModelPricing: lookup } = await loadWithCatalogue(dbRows);
    expect(await lookup(modelId)).toBeNull();
  });
});

describe("priceReportedCall — an in-region id served by an AWS GovCloud Bedrock endpoint", () => {
  type Rates = Record<string, number | null | undefined>;
  /** The price file's row of this name, as the price table holds it. */
  const shippedRow = (modelName: string) => {
    const row = (
      standardModels as Array<{
        modelName: string;
        matchPattern: string;
        regionalPremium?: number | null;
        prices: Rates;
      }>
    ).find((r) => r.modelName === modelName)!;
    return {
      modelName: row.modelName,
      matchPattern: row.matchPattern,
      regionalPremium: row.regionalPremium ?? null,
      prices: Object.entries(row.prices).flatMap(([usageType, price]) =>
        price == null ? [] : [{ usageType, price }],
      ),
    };
  };
  const GPT_54 = shippedRow("gpt-5.4");
  // AWS's GPT-5.4 model card lists GovCloud (US-West) in-region (bedrock-mantle) at
  // 3.375 / 20.25 / 0.3375 per 1M.
  const GPT_54_GOVCLOUD = shippedRow("us-gov.openai.gpt-5.4");
  const CALL = { input: 1_000, output: 100, cacheRead: 200, cost: 0 };
  const COMMERCIAL = (1_000 * 2.75 + 100 * 16.5 + 200 * 0.275) / 1e6;
  const GOVCLOUD = (1_000 * 3.375 + 100 * 20.25 + 200 * 0.3375) / 1e6;
  const GOVCLOUD_MANTLE = "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1";

  it("prices the call from the id's us-gov. row", async () => {
    const { priceReportedCall: price } = await loadWithCatalogue([GPT_54, GPT_54_GOVCLOUD]);
    expect(await price("openai.gpt-5.4", CALL, GOVCLOUD_MANTLE)).toBeCloseTo(GOVCLOUD, 12);
    const runtime = "https://bedrock-runtime.us-gov-east-1.amazonaws.com/openai/v1";
    expect(await price("openai.gpt-5.4", CALL, runtime)).toBeCloseTo(GOVCLOUD, 12);
    // A saved base URL that URL parsing, as the request does, reads as the GovCloud host.
    const oneSlash = "https:/bedrock-mantle.us-gov-west-1.api.aws/openai/v1";
    expect(await price("openai.gpt-5.4", CALL, oneSlash)).toBeCloseTo(GOVCLOUD, 12);
  });

  it("records no cost when the price file has no us-gov. row, never the commercial rate", async () => {
    // GPT-6 Sol has no us-gov. row: AWS sells it in-region only in us-east-1.
    const { priceReportedCall: price } = await loadWithCatalogue([
      shippedRow("gpt-6-sol"),
      GPT_54_GOVCLOUD,
    ]);
    expect(await price("openai.gpt-6-sol", CALL)).toBeGreaterThan(0);
    expect(await price("openai.gpt-6-sol", CALL, GOVCLOUD_MANTLE)).toBe(0);
  });

  it.each([
    undefined,
    null,
    "",
    "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
    // An API Gateway runs in GovCloud, but its integration picks the backend.
    "https://example.execute-api.us-gov-west-1.amazonaws.com/v1",
    "https://llm.us-gov-west-1.example.com/v1",
  ])("keeps the commercial in-region rate on endpoint %s", async (endpoint) => {
    const { priceReportedCall: price } = await loadWithCatalogue([GPT_54, GPT_54_GOVCLOUD]);
    expect(await price("openai.gpt-5.4", CALL, endpoint)).toBeCloseTo(COMMERCIAL, 12);
  });

  it("prices other ids as sent and keeps a reported cost", async () => {
    const { priceReportedCall: price } = await loadWithCatalogue([GPT_54, GPT_54_GOVCLOUD]);
    expect(await price("us-gov.openai.gpt-5.4", CALL, GOVCLOUD_MANTLE)).toBeCloseTo(GOVCLOUD, 12);
    expect(await price("us.openai.gpt-5.4", CALL, GOVCLOUD_MANTLE)).toBeCloseTo(COMMERCIAL, 12);
    expect(await price("gpt-5.4", CALL, GOVCLOUD_MANTLE)).toBeCloseTo(COMMERCIAL / 1.1, 12);
    expect(await price("openai.gpt-5.4", { ...CALL, cost: 0.5 }, GOVCLOUD_MANTLE)).toBe(0.5);
  });
});

describe("bedrockEndpointRegion — the region a Bedrock endpoint host names", () => {
  it.each([
    ["bedrock-mantle.us-gov-west-1.api.aws", "us-gov-west-1"],
    ["bedrock-mantle.us-gov-west-1.api.aws:443", "us-gov-west-1"],
    ["BEDROCK-MANTLE.US-GOV-WEST-1.API.AWS", "us-gov-west-1"],
    ["bedrock-mantle.us-gov-west-1.api.aws.", "us-gov-west-1"],
    [" bedrock-mantle.us-gov-west-1.api.aws ", "us-gov-west-1"],
    ["bedrock-runtime.us-gov-west-1.amazonaws.com", "us-gov-west-1"],
    ["bedrock-fips.us-gov-west-1.amazonaws.com", "us-gov-west-1"],
    ["bedrock-runtime-fips.us-gov-west-1.amazonaws.com", "us-gov-west-1"],
    ["bedrock-mantle.us-gov-east-1.api.aws", "us-gov-east-1"],
    ["https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["https://user:pw@bedrock-mantle.us-gov-west-1.api.aws:8443/openai/v1", "us-gov-west-1"],
    ["https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1/", "us-gov-west-1"],
    ["HTTPS://BEDROCK-MANTLE.US-GOV-WEST-1.API.AWS/openai/v1", "us-gov-west-1"],
    // Spellings that URL parsing reads as the same host, as a request to them does.
    ["https:/bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["https:bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["https:\\\\bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["https:///bedrock-mantle.us-gov-west-1.api.aws/openai/v1", "us-gov-west-1"],
    ["https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com/openai/v1", "us-gov-west-1"],
    ["vpce-0a1b2c3d-e5f6.bedrock-runtime.us-gov-west-1.vpce.amazonaws.com", "us-gov-west-1"],
    ["https://bedrock-mantle.us-east-1.api.aws/openai/v1", "us-east-1"],
    ["bedrock-runtime.ap-southeast-2.amazonaws.com", "ap-southeast-2"],
  ])("reads %s as %s", (endpoint, region) => {
    expect(bedrockEndpointRegion(endpoint)).toBe(region);
  });

  it.each([
    "example.execute-api.us-gov-west-1.amazonaws.com",
    "https://example.execute-api.us-gov-west-1.amazonaws.com/prod/v1",
    "us-gov-west-1.proxy.example.com",
    "https://llm.us-gov-west-1.example.com/v1",
    "bedrock-mantle.us-gov-west-1.example.com",
    "bedrock-mantle.us-gov-west-1.api.aws.example.com",
    "https://proxy.example.com/bedrock-mantle.us-gov-west-1.api.aws/v1",
    "https://proxy.example.com/?host=bedrock-mantle.us-gov-west-1.api.aws",
    // A backslash ends the host, so a request goes to proxy.example.com.
    "https://proxy.example.com\\@bedrock-mantle.us-gov-west-1.api.aws/v1",
    "bedrock-mantle.us-gov-west-1a.api.aws",
    "bedrock-mantle.usgov-west-1.api.aws",
    "http://[bad",
    "",
  ])("names no region for %s", (endpoint) => {
    expect(bedrockEndpointRegion(endpoint)).toBeNull();
  });
});

describe("callEndpoint — where pi-ai's Bedrock Converse transport sends a call", () => {
  const CONVERSE = "bedrock-converse-stream";
  const GPT_OSS = "openai.gpt-oss-120b-1:0";
  const runtime = (region: string) => `https://bedrock-runtime.${region}.amazonaws.com`;
  // The base URL pi-ai's registry gives its amazon-bedrock models.
  const REGISTRY = runtime("us-east-1");
  const GOV_VPCE = "https://vpce-0a1b2c3d-e5f6.bedrock-runtime.us-gov-west-1.vpce.amazonaws.com";
  const GOV_MANTLE = "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1";
  const PROXY = "https://bedrock-proxy.example.com/v1";
  const GOV_ARN =
    "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.openai.gpt-oss-120b-1:0";

  it.each([
    // No base URL, or the registry's: the client's region.
    ["", { AWS_REGION: "us-gov-west-1" }, runtime("us-gov-west-1")],
    [REGISTRY, { AWS_REGION: "us-gov-west-1" }, runtime("us-gov-west-1")],
    [REGISTRY, { AWS_REGION: "us-gov-east-1" }, runtime("us-gov-east-1")],
    ["", { AWS_DEFAULT_REGION: "us-gov-west-1" }, runtime("us-gov-west-1")],
    ["", { AWS_REGION: "us-east-1", AWS_DEFAULT_REGION: "us-gov-west-1" }, runtime("us-east-1")],
    [
      "",
      { AWS_REGION: "us-gov-west-1", AWS_DEFAULT_REGION: "us-east-1" },
      runtime("us-gov-west-1"),
    ],
    ["", { AWS_REGION: "", AWS_DEFAULT_REGION: "us-gov-west-1" }, runtime("us-gov-west-1")],
    ["", { AWS_REGION: "us-west-2" }, runtime("us-west-2")],
    ["", {}, runtime("us-east-1")],
    // A standard bedrock-runtime host is called only when no region or profile is set.
    [REGISTRY, {}, REGISTRY],
    [runtime("us-gov-west-1"), {}, runtime("us-gov-west-1")],
    [runtime("us-gov-west-1"), { AWS_REGION: "us-east-1" }, runtime("us-east-1")],
    [
      "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
      { AWS_REGION: "us-west-2" },
      runtime("us-west-2"),
    ],
    [
      "https:/bedrock-runtime.us-gov-west-1.amazonaws.com",
      { AWS_REGION: "us-east-1" },
      runtime("us-east-1"),
    ],
    // Any other base URL is always the endpoint.
    [GOV_VPCE, { AWS_REGION: "us-east-1" }, GOV_VPCE],
    [GOV_MANTLE, { AWS_REGION: "us-east-1" }, GOV_MANTLE],
    [PROXY, { AWS_REGION: "us-gov-west-1" }, PROXY],
    [`${runtime("us-gov-west-1")}./`, { AWS_REGION: "us-east-1" }, `${runtime("us-gov-west-1")}./`],
    // With only AWS_PROFILE, the SDK reads the profile's region: the base URL stands.
    ["", { AWS_PROFILE: "gov" }, ""],
    [REGISTRY, { AWS_PROFILE: "gov" }, REGISTRY],
    [runtime("us-gov-west-1"), { AWS_PROFILE: "commercial" }, runtime("us-gov-west-1")],
    [REGISTRY, { AWS_PROFILE: "gov", AWS_REGION: "us-gov-west-1" }, runtime("us-gov-west-1")],
  ])("calls %s with %o at %s", (baseUrl, env, endpoint) => {
    expect(callEndpoint({ id: GPT_OSS, api: CONVERSE, baseUrl }, env)).toBe(endpoint);
  });

  it("takes an inference profile ARN's region, as pi-ai 0.80.3 does", () => {
    const env = { AWS_REGION: "us-east-1" };
    expect(callEndpoint({ id: GOV_ARN, api: CONVERSE, baseUrl: "" }, env)).toBe(
      runtime("us-gov-west-1"),
    );
    expect(callEndpoint({ id: GOV_ARN, api: CONVERSE, baseUrl: PROXY }, env)).toBe(PROXY);
  });

  it("keeps the base URL on every other API, whatever the AWS region", () => {
    const at = (api: string, baseUrl: string, region: string) =>
      callEndpoint({ id: GPT_OSS, api, baseUrl }, { AWS_REGION: region });
    expect(at("openai-completions", REGISTRY, "us-gov-west-1")).toBe(REGISTRY);
    expect(at("openai-responses", GOV_MANTLE, "us-east-1")).toBe(GOV_MANTLE);
    expect(at("anthropic-messages", "", "us-gov-west-1")).toBe("");
    expect(callEndpoint(undefined, { AWS_REGION: "us-gov-west-1" })).toBeUndefined();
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
