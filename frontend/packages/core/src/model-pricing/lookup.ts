import { prisma } from "../lib/prisma.ts";
import { registerCacheClear } from "./sync-standard-prices.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };

export interface LongContextPrices {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheWrite1h: number | null;
}

export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  // Optional Anthropic 1-hour cache-write rate (2.0x input, versus 1.25x for the
  // default 5-minute write). null when a model doesn't distinguish TTLs, in which
  // case the combined `cacheWrite` rate (which already equals the 5-minute rate) is
  // used. Only `cacheWrite1h` is populated in the price table today.
  cacheWrite1h: number | null;
  // A prompt over `threshold` tokens (uncached + cache read + cache write) is
  // billed on `prices`. Null means one rate at any length. A null long rate
  // keeps that category on the short card. A rate of 0 is used.
  long: { threshold: number; prices: LongContextPrices } | null;
}

interface CachedModel {
  modelName: string;
  // Compiled at cache-load time, or null when the catalogue pattern cannot compile.
  matcher: RegExp | null;
  // Multiplier for a regional Bedrock id. Null means the card is the price.
  regionalPremium: number | null;
  prices: ModelPricing;
}

// Bedrock regional and country profiles. global. is the base endpoint.
// Same list as _REGIONAL_PREFIXES in the Python worker.
export const REGIONAL_PREFIXES = ["us", "eu", "apac", "jp", "au", "in", "ca"] as const;
// Bedrock in-region ids carry only the vendor (openai.gpt-6-sol), billed at the same
// premium as a regional profile. Same list as _IN_REGION_VENDORS in the Python worker.
export const IN_REGION_VENDORS = ["anthropic", "openai", "xai"] as const;
const REGIONAL_PROFILE = new RegExp(
  `^(?:${[...REGIONAL_PREFIXES, ...IN_REGION_VENDORS].join("|")})\\.`,
  "i",
);

/** True for a regional or country Bedrock profile ID (us., eu., in., ...). */
export function isRegionalProfileId(modelId: string): boolean {
  return REGIONAL_PROFILE.test(modelId);
}

// `matchPattern` values are authored for the Python worker, which accepts the PCRE
// inline flag `(?i)`. JavaScript's RegExp does not — it throws "Invalid group" — and
// every catalogue pattern carries that prefix. Case-insensitivity is already supplied
// by the "i" flag below, so the inline flag is redundant here and is stripped.
const INLINE_IGNORECASE_PREFIX = /^\(\?i\)/;

/**
 * Compile a catalogue match pattern for the JS path, or null if it cannot compile.
 *
 * Called once per cache load rather than per lookup, so an uncompilable pattern is
 * reported once instead of on every pricing call.
 */
function compileMatchPattern(matchPattern: string, modelName: string): RegExp | null {
  try {
    return new RegExp(matchPattern.replace(INLINE_IGNORECASE_PREFIX, ""), "i");
  } catch (err) {
    // A pattern that cannot compile is a catalogue defect. Swallowing it silently is
    // what hid the fallback being dead: pricing just returned null and looked free.
    console.warn(
      `[model-pricing] Ignoring uncompilable matchPattern for "${modelName}": ${matchPattern}`,
      err,
    );
    return null;
  }
}

/** One catalogue row as the price table stores it: rates by usage type, `*_long` for the long card. */
function toCachedModel(
  row: {
    modelName: string;
    matchPattern: string;
    regionalPremium: number | null;
    longContextThreshold: number | null;
  },
  priceMap: Record<string, number>,
): CachedModel {
  const threshold = row.longContextThreshold;
  return {
    modelName: row.modelName,
    matcher: compileMatchPattern(row.matchPattern, row.modelName),
    regionalPremium: row.regionalPremium,
    prices: {
      input: priceMap["input"] ?? 0,
      output: priceMap["output"] ?? 0,
      cacheRead: priceMap["cacheRead"] ?? null,
      cacheWrite: priceMap["cacheWrite"] ?? null,
      cacheWrite1h: priceMap["cacheWrite1h"] ?? null,
      long:
        threshold == null
          ? null
          : {
              threshold,
              prices: {
                input: priceMap["input_long"] ?? null,
                output: priceMap["output_long"] ?? null,
                cacheRead: priceMap["cacheRead_long"] ?? null,
                cacheWrite: priceMap["cacheWrite_long"] ?? null,
                cacheWrite1h: priceMap["cacheWrite1h_long"] ?? null,
              },
            },
    },
  };
}

type FileRates = Record<string, number | null | undefined>;
interface PriceFileRow {
  modelName: string;
  matchPattern: string;
  regionalPremium?: number | null;
  longContext?: { thresholdTokens: number; prices: FileRates } | null;
  prices: FileRates;
}

/**
 * The price file this build ships, read the way syncStandardPrices writes it to the
 * table. The model resolver reads the same file when it zeroes a long-context row's
 * stream rates, so the call is priced from the card that zeroing assumed.
 */
const fileModels: CachedModel[] = (standardModels as PriceFileRow[]).map((row) => {
  const priceMap: Record<string, number> = {};
  for (const [usageType, price] of Object.entries(row.prices)) {
    if (price != null) priceMap[usageType] = price;
  }
  for (const [usageType, price] of Object.entries(row.longContext?.prices ?? {})) {
    if (price != null) priceMap[`${usageType}_long`] = price;
  }
  return toCachedModel(
    {
      modelName: row.modelName,
      matchPattern: row.matchPattern,
      regionalPremium: row.regionalPremium ?? null,
      longContextThreshold: row.longContext?.thresholdTokens ?? null,
    },
    priceMap,
  );
});

let cache: CachedModel[] | null = null;

function clearCache(): void {
  cache = null;
}

// Register with sync module so cache is invalidated after sync
registerCacheClear(clearCache);

async function loadCache(): Promise<CachedModel[]> {
  if (cache) return cache;

  const models = await prisma.standardModel.findMany({
    include: { prices: true },
  });

  cache = models.map((m) => {
    const priceMap: Record<string, number> = {};
    for (const p of m.prices) {
      priceMap[p.usageType] = Number(p.price);
    }
    return toCachedModel(
      {
        modelName: m.modelName,
        matchPattern: m.matchPattern,
        regionalPremium: m.regionalPremium == null ? null : Number(m.regionalPremium),
        longContextThreshold: m.longContextThreshold ?? null,
      },
      priceMap,
    );
  });

  return cache;
}

function scaleRate(rate: number | null | undefined, premium: number): number | null {
  return rate == null ? null : rate * premium;
}

function scaleLong(long: ModelPricing["long"], premium: number): ModelPricing["long"] {
  if (long == null) return long;
  return {
    threshold: long.threshold,
    prices: {
      input: scaleRate(long.prices.input, premium),
      output: scaleRate(long.prices.output, premium),
      cacheRead: scaleRate(long.prices.cacheRead, premium),
      cacheWrite: scaleRate(long.prices.cacheWrite, premium),
      cacheWrite1h: scaleRate(long.prices.cacheWrite1h, premium),
    },
  };
}

function ratesFor(modelId: string, model: CachedModel): ModelPricing {
  const premium = model.regionalPremium;
  // 0 is unset, matching Python's `if not premium`. A cleared column must not price at $0.
  if (!premium || !isRegionalProfileId(modelId)) return model.prices;
  return {
    input: model.prices.input * premium,
    output: model.prices.output * premium,
    cacheRead: scaleRate(model.prices.cacheRead, premium),
    cacheWrite: scaleRate(model.prices.cacheWrite, premium),
    cacheWrite1h: scaleRate(model.prices.cacheWrite1h, premium),
    long: scaleLong(model.prices.long, premium),
  };
}

function cardForPrompt(pricing: ModelPricing, promptTokens: number): ModelPricing {
  const long = pricing.long;
  if (long == null || promptTokens <= long.threshold) return pricing;
  const next = long.prices;
  return {
    ...pricing,
    input: next.input ?? pricing.input,
    output: next.output ?? pricing.output,
    cacheRead: next.cacheRead ?? pricing.cacheRead,
    cacheWrite: next.cacheWrite ?? pricing.cacheWrite,
    cacheWrite1h: next.cacheWrite1h ?? pricing.cacheWrite1h,
  };
}

function findRates(models: CachedModel[], modelId: string): ModelPricing | null {
  // Exact match
  const exact = models.find((m) => m.modelName === modelId);
  if (exact) return ratesFor(modelId, exact);

  // Regex fallback — catches provider-prefixed and Bedrock/Vertex-style aliases
  // (e.g. "anthropic/claude-opus-5", "us.anthropic.claude-opus-5-v1:0").
  for (const m of models) {
    if (m.matcher?.test(modelId)) return ratesFor(modelId, m);
  }

  return null;
}

/**
 * Look up pricing for a model by name.
 * Tries exact match on modelName first, then regex matchPattern fallback.
 * Returns prices in USD per token, or null if not found.
 *
 * The price file this build ships is searched first. The price table is read only for
 * a model the file does not cover, such as a row a later file dropped. Each process
 * loads the table once and reloads it only after its own sync, so for a row the file
 * has, the table can still hold an older card, or no row at all.
 */
export async function getModelPricing(modelId: string): Promise<ModelPricing | null> {
  return findRates(fileModels, modelId) ?? findRates(await loadCache(), modelId);
}

/**
 * Price token counts against a known ModelPricing. Pure (no DB lookup), so it is
 * unit-testable without mocking Prisma, and mirrors the Python worker's cost formula.
 *
 * The 1-hour cache-write portion (cacheWrite1hTokens) is a sub-partition of
 * cacheWriteTokens: clamped non-negative and capped so `1h <= total`, with the
 * remainder priced at the combined `cacheWrite` rate (which already equals the
 * 5-minute / default rate) and the 1-hour portion at its own rate (falling back to
 * `cacheWrite`). When no 1-hour portion is supplied the remainder is the whole write
 * total, so the result is identical to the pre-split formula.
 */
export function calculateCostFromPricing(
  pricing: ModelPricing,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number = 0,
  cacheWriteTokens: number = 0,
  cacheWrite1hTokens: number = 0,
): number {
  // Clamp every count non-negative so malformed input can't produce a negative
  // cost, mirroring the worker's normalize_token_usage.
  const input = Math.max(inputTokens, 0);
  const output = Math.max(outputTokens, 0);
  const cacheRead = Math.max(cacheReadTokens, 0);
  const cacheWrite = Math.max(cacheWriteTokens, 0);
  const cacheWrite1h = Math.min(Math.max(cacheWrite1hTokens, 0), cacheWrite);
  // The 1-hour write is already inside cacheWrite, so it is not added again.
  const promptTokens = input + cacheRead + cacheWrite;
  const card = cardForPrompt(pricing, promptTokens);
  const remainder = cacheWrite - cacheWrite1h;
  const cacheWriteRate = card.cacheWrite ?? 0;

  // `|| cacheWriteRate` (not `??`): a 0 rate is treated as unset and falls back to the
  // base cache-write rate, matching the Python worker's truthy `_rate` fallback so the
  // two cost formulas agree for every input (incl. an explicit cacheWrite1h of 0).
  return (
    input * card.input +
    output * card.output +
    cacheRead * (card.cacheRead ?? 0) +
    remainder * cacheWriteRate +
    cacheWrite1h * (card.cacheWrite1h || cacheWriteRate)
  );
}

/**
 * Calculate cost in USD given model ID and token counts.
 * Returns 0 if the model is not found in the pricing table.
 */
export async function calculateCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number = 0,
  cacheWriteTokens: number = 0,
  cacheWrite1hTokens: number = 0,
): Promise<number> {
  const pricing = await getModelPricing(modelId);
  if (!pricing) return 0;

  return calculateCostFromPricing(
    pricing,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
  );
}

// An AWS GovCloud (US) region, such as us-gov-west-1.
const GOVCLOUD_REGION = /^us-gov-[a-z]+-\d+$/i;
// A Bedrock endpoint host, which names the region it serves: bedrock-runtime.<region>.
// amazonaws.com, bedrock-mantle.<region>.api.aws, the bedrock and -fips forms, and a VPC
// endpoint's vpce-<id>. name for one. Any other host, such as an API Gateway in front of
// Bedrock, names where that host runs. Same pattern as _BEDROCK_HOST in the Python worker.
const BEDROCK_HOST =
  /^(?:vpce-[a-z0-9-]+\.)?bedrock(?:-runtime|-mantle)?(?:-fips)?\.([a-z]{2}(?:-[a-z]+)+-\d+)\.(?:vpce\.)?(?:amazonaws\.com|api\.aws)$/i;
const IN_REGION_ID = new RegExp(`^(?:${IN_REGION_VENDORS.join("|")})\\.`, "i");

/** The region a Bedrock endpoint's base URL, host or host:port names, else null. */
export function bedrockEndpointRegion(endpoint: string | null | undefined): string | null {
  const value = endpoint?.trim();
  if (!value) return null;
  let host: string | undefined;
  try {
    // An http(s) URL, read as a request to it is: https:/h, https:h and https:\\h name h.
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") host = url.hostname;
  } catch {
    // Not an absolute URL.
  }
  try {
    // A bare host or host:port (which parses as a scheme) against a placeholder base URL.
    host ??= new URL(value.includes("//") ? value : `//${value}`, "https://h.invalid").hostname;
  } catch {
    return null; // an unparseable host names no region
  }
  return BEDROCK_HOST.exec(host.toLowerCase().replace(/\.+$/, ""))?.[1] ?? null;
}

/**
 * The ID a call is priced as. An in-region ID that a Bedrock endpoint in AWS GovCloud
 * served is billed at its GovCloud rate, so it is priced as its us-gov. ID: from that
 * row, and not at all when the price file has none. Same rule as the Python worker's
 * govcloud_model on a span that names a GovCloud Bedrock endpoint.
 */
export function pricedModelId(modelId: string, endpoint?: string | null): string {
  const region = bedrockEndpointRegion(endpoint);
  return region && GOVCLOUD_REGION.test(region) && IN_REGION_ID.test(modelId)
    ? `us-gov.${modelId}`
    : modelId;
}

// pi-ai's patterns for a standard bedrock-runtime host (providers/amazon-bedrock.js in
// 0.74.0, api/bedrock-converse-stream.js in 0.80.3) and an inference profile ARN (0.80.3).
const STANDARD_RUNTIME_HOST = /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/;
const INFERENCE_PROFILE_ARN = /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/;

function standardRuntimeRegion(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return STANDARD_RUNTIME_HOST.exec(new URL(baseUrl).hostname.toLowerCase())?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The endpoint a call to `model` goes to, which pricedModelId reads. That is its base
 * URL, except on the Bedrock Converse API, where this follows pi-ai. A base URL that
 * isn't a standard bedrock-runtime host is always called, and so is a standard one when
 * no region or profile is set. Otherwise the client calls its region: an inference
 * profile ARN's (0.80.3 only; an ARN is priced as sent either way), else AWS_REGION, else
 * AWS_DEFAULT_REGION, else us-east-1. With only AWS_PROFILE set, the SDK reads the region
 * from that profile, which this does not, so the call is priced by its base URL.
 */
export function callEndpoint(
  model: { id: string; api: string; baseUrl?: string } | null | undefined,
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): string | undefined {
  if (model?.api !== "bedrock-converse-stream") return model?.baseUrl;
  const configuredRegion = env.AWS_REGION || env.AWS_DEFAULT_REGION || undefined;
  const hasProfile = Boolean(env.AWS_PROFILE);
  const pinned = !standardRuntimeRegion(model.baseUrl) || (!configuredRegion && !hasProfile);
  if (pinned && model.baseUrl) return model.baseUrl;
  const region =
    INFERENCE_PROFILE_ARN.exec(model.id)?.[1] ||
    configuredRegion ||
    (hasProfile ? undefined : "us-east-1");
  return region ? `https://bedrock-runtime.${region}.amazonaws.com` : model.baseUrl;
}

export interface ReportedCall {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  /** Provider or stream total. 0 means this call still needs the price file. */
  cost: number;
}

/**
 * Keep a positive reported cost. Otherwise price this one call from the catalogue, as
 * the ID `pricedModelId` gives for the endpoint that served it (the provider's base URL).
 */
export async function priceReportedCall(
  modelId: string,
  call: ReportedCall,
  endpoint?: string | null,
): Promise<number> {
  if (call.cost > 0) return call.cost;
  return calculateCost(
    pricedModelId(modelId, endpoint),
    call.input,
    call.output,
    call.cacheRead ?? 0,
    call.cacheWrite ?? 0,
    call.cacheWrite1h ?? 0,
  );
}
