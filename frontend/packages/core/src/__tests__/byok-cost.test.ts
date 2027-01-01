import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  ADAPTER_MODELS,
  BEDROCK_USE_DEFAULT_CREDENTIALS,
  isDecisionModelId,
} from "../llm-providers.ts";
import { callEndpoint, priceReportedCall } from "../model-pricing/lookup.ts";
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

describe("BYOK run cost on an AWS GovCloud Bedrock endpoint", () => {
  const at = (adapter: string, baseUrl: string): ProviderModelConfig => ({
    ...byok(adapter),
    baseUrl,
  });
  const COUNTS = { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 };
  const UNPRICED = { ...COUNTS, cost: 0 };

  /** priceCall, recorded as an agent run records it: against the model's endpoint. */
  async function priceCallAt(model: Model<Api>, counts: Counts) {
    const usage = {
      ...counts,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const streamed = calculateCost(model, usage).total;
    const recorded = await priceReportedCall(
      model.id,
      { ...counts, cost: streamed },
      model.baseUrl,
    );
    return { streamed, recorded };
  }

  it.each([
    "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1",
    // Saved spellings the provider form accepts and a request resolves to that host.
    "https:/bedrock-mantle.us-gov-west-1.api.aws/openai/v1",
    "https:bedrock-mantle.us-gov-west-1.api.aws/openai/v1",
    "https:\\\\bedrock-mantle.us-gov-west-1.api.aws/openai/v1",
  ])("streams and records an in-region id at %s as its us-gov. id", async (endpoint) => {
    const model = resolvePiModel("openai.gpt-5.4", at("openai", endpoint));
    const { streamed, recorded } = await priceCallAt(model, COUNTS);
    // The cost at the price file's us-gov.openai.gpt-5.4 row.
    const govcloud = await priceReportedCall("us-gov.openai.gpt-5.4", UNPRICED);
    const commercial = await priceReportedCall("openai.gpt-5.4", UNPRICED);

    expect(govcloud).toBeGreaterThan(0);
    expect(commercial).toBeGreaterThan(0);
    expect(recorded).not.toBeCloseTo(commercial, 9);
    expect(recorded).toBeCloseTo(govcloud, 12);
    expect(streamed).toBeCloseTo(govcloud, 12);
  });

  it("records a model with no GovCloud price at no cost there", async () => {
    // AWS serves Haiku 4.5 in-region on bedrock-mantle in us-gov-west-1 but lists no
    // GovCloud price for it.
    const id = "anthropic.claude-haiku-4-5";
    const mantle = (region: string) => `https://bedrock-mantle.${region}.api.aws/anthropic`;
    const gov = resolvePiModel(id, at("anthropic", mantle("us-gov-west-1")));
    const commercial = resolvePiModel(id, at("anthropic", mantle("us-east-1")));

    expect(await priceCallAt(gov, COUNTS)).toEqual({ streamed: 0, recorded: 0 });
    expect((await priceCallAt(commercial, COUNTS)).recorded).toBeCloseTo(
      (1_000 * 1.1 + 100 * 5.5) / 1e6,
      12,
    );
  });

  it("keeps the commercial in-region rate behind an API Gateway in GovCloud", async () => {
    const gateway = "https://example.execute-api.us-gov-west-1.amazonaws.com/v1";
    const model = resolvePiModel("openai.gpt-5.4", at("openai", gateway));
    expect((await priceCallAt(model, COUNTS)).recorded).toBeCloseTo(
      (1_000 * 2.75 + 100 * 16.5) / 1e6,
      12,
    );
  });
});

describe("BYOK run cost on the AWS Bedrock adapter, in the region its client calls", () => {
  const bedrock = (baseUrl: string | null = null): ProviderModelConfig => ({
    adapter: "amazon-bedrock",
    key: BEDROCK_USE_DEFAULT_CREDENTIALS,
    baseUrl,
    config: null,
  });
  const COUNTS = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  const GOV_RUNTIME = "https://bedrock-runtime.us-gov-west-1.amazonaws.com";
  const GOV_MANTLE = "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1";
  const GPT_OSS = "openai.gpt-oss-120b-1:0";

  beforeEach(() => {
    for (const name of ["AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE"]) {
      vi.stubEnv(name, undefined);
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  /** One call as an agent run streams it and records it, at the endpoint its model calls. */
  async function run(modelId: string, provider: ProviderModelConfig) {
    const model = resolvePiModel(modelId, provider);
    const usage = {
      ...COUNTS,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const streamed = calculateCost(model, usage).total;
    const recorded = await priceReportedCall(
      model.id,
      { ...COUNTS, cost: streamed },
      callEndpoint(model),
    );
    return { streamed, recorded };
  }

  /** The cost of these counts as `modelId`'s row gives it, or 0 without one. */
  const rowCost = (modelId: string) => priceReportedCall(modelId, { ...COUNTS, cost: 0 });

  async function expectGovCloud(
    cost: { streamed: number; recorded: number },
    modelId: string,
    commercial: number,
  ) {
    const govcloud = await rowCost(`us-gov.${modelId}`);
    expect(commercial).toBeGreaterThan(0);
    expect(cost.recorded).not.toBeCloseTo(commercial, 9);
    expect(cost.streamed).toBeCloseTo(govcloud, 12);
    expect(cost.recorded).toBeCloseTo(govcloud, 12);
  }

  it.each([
    ["AWS_REGION", "us-gov-west-1", "openai.gpt-oss-120b-1:0"],
    ["AWS_REGION", "us-gov-east-1", "openai.gpt-oss-120b-1:0"],
    ["AWS_REGION", "us-gov-west-1", "openai.gpt-oss-20b-1:0"],
    ["AWS_DEFAULT_REGION", "us-gov-west-1", "openai.gpt-oss-120b-1:0"],
    ["AWS_DEFAULT_REGION", "us-gov-west-1", "openai.gpt-oss-20b-1:0"],
    // Not in pi-ai's registry, so its model has no base URL at all.
    ["AWS_REGION", "us-gov-west-1", "anthropic.claude-sonnet-5-5"],
  ])("with no base URL and %s=%s, prices %s as its us-gov. id", async (name, region, id) => {
    const { recorded: commercial } = await run(id, bedrock());
    vi.stubEnv(name, region);
    await expectGovCloud(await run(id, bedrock()), id, commercial);
  });

  it("reads AWS_REGION before AWS_DEFAULT_REGION, as the client does", async () => {
    const { recorded: commercial } = await run(GPT_OSS, bedrock());
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_DEFAULT_REGION", "us-gov-west-1");
    expect((await run(GPT_OSS, bedrock())).recorded).toBeCloseTo(commercial, 12);
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    vi.stubEnv("AWS_DEFAULT_REGION", "us-east-1");
    await expectGovCloud(await run(GPT_OSS, bedrock()), GPT_OSS, commercial);
  });

  it.each(["us-east-1", "us-west-2"])(
    "keeps the commercial rate with no base URL and AWS_REGION=%s",
    async (region) => {
      const before = await run(GPT_OSS, bedrock());
      vi.stubEnv("AWS_REGION", region);
      expect(before.recorded).toBeGreaterThan(0);
      expect(await run(GPT_OSS, bedrock())).toEqual(before);
    },
  );

  it("follows the AWS region over a standard bedrock-runtime base URL, both ways", async () => {
    const commercialHost = "https://bedrock-runtime.us-east-1.amazonaws.com";
    const { recorded: commercial } = await run(GPT_OSS, bedrock(commercialHost));
    // With no region set, the client calls the base URL's host.
    await expectGovCloud(await run(GPT_OSS, bedrock(GOV_RUNTIME)), GPT_OSS, commercial);
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    await expectGovCloud(await run(GPT_OSS, bedrock(commercialHost)), GPT_OSS, commercial);
    vi.stubEnv("AWS_REGION", "us-east-1");
    expect((await run(GPT_OSS, bedrock(GOV_RUNTIME))).recorded).toBeCloseTo(commercial, 12);
  });

  it("prices a call to any other base URL by that URL's host", async () => {
    const { recorded: commercial } = await run(GPT_OSS, bedrock());
    const vpce = "https://vpce-0a1b2c3d-e5f6.bedrock-runtime.us-gov-west-1.vpce.amazonaws.com";
    vi.stubEnv("AWS_REGION", "us-east-1");
    await expectGovCloud(await run(GPT_OSS, bedrock(vpce)), GPT_OSS, commercial);
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    const proxied = await run(GPT_OSS, bedrock("https://bedrock-proxy.example.com/v1"));
    expect(proxied.recorded).toBeCloseTo(commercial, 12);
  });

  it("prices by the base URL with only AWS_PROFILE set, else by the region", async () => {
    const { recorded: commercial } = await run(GPT_OSS, bedrock());
    vi.stubEnv("AWS_PROFILE", "govcloud");
    expect((await run(GPT_OSS, bedrock())).recorded).toBeCloseTo(commercial, 12);
    await expectGovCloud(await run(GPT_OSS, bedrock(GOV_RUNTIME)), GPT_OSS, commercial);
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    await expectGovCloud(await run(GPT_OSS, bedrock()), GPT_OSS, commercial);
  });

  it.each([
    // Profile IDs and ARNs carry their own routing and are priced as sent.
    "us-gov.openai.gpt-oss-120b-1:0",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.openai.gpt-oss-120b-1:0",
    // Vendors outside the in-region rule keep the rate they had.
    "amazon.nova-pro-v1:0",
    "nvidia.nemotron-nano-12b-v2",
    "meta.llama3-70b-instruct-v1:0",
  ])("prices %s as before in a GovCloud region", async (id) => {
    const before = await run(id, bedrock());
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    expect(await run(id, bedrock())).toEqual(before);
    expect(await run(id, bedrock(GOV_RUNTIME))).toEqual(before);
  });

  it("keeps Nova and Nemotron at their rates, and Llama 3 unpriced, on GovCloud", async () => {
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    for (const id of ["amazon.nova-pro-v1:0", "nvidia.nemotron-nano-12b-v2"]) {
      const { streamed, recorded } = await run(id, bedrock());
      expect(streamed, id).toBeGreaterThan(0);
      expect(recorded, id).toBe(streamed);
    }
    expect(await run("meta.llama3-70b-instruct-v1:0", bedrock())).toEqual({
      streamed: 0,
      recorded: 0,
    });
  });

  it("leaves an OpenAI-compatible provider at a Bedrock host on its base URL", async () => {
    const openai = (baseUrl: string): ProviderModelConfig => ({ ...byok("openai"), baseUrl });
    const commercialMantle = "https://bedrock-mantle.us-east-1.api.aws/openai/v1";
    const id = "openai.gpt-5.4";
    const { recorded: commercial } = await run(id, openai(commercialMantle));
    vi.stubEnv("AWS_REGION", "us-east-1");
    await expectGovCloud(await run(id, openai(GOV_MANTLE)), id, commercial);
    vi.stubEnv("AWS_REGION", "us-gov-west-1");
    expect((await run(id, openai(commercialMantle))).recorded).toBeCloseTo(commercial, 12);
  });
});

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
