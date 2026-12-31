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

/** An OpenAI service tier with its own rates: Fast ("priority") or Flex. */
export type ServiceTier = "priority" | "flex";

// A tier's rate sits next to the Standard one with the tier as a suffix
// (inputPriority, cacheReadFlex), also on the long card (inputPriority_long).
// Same keys and fallback as the Python worker (backend/worker/tokens/pricing.py).
const TIER_RATE_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
type TierRates = Partial<Record<(typeof TIER_RATE_KEYS)[number], number>>;
type TierCards = Record<ServiceTier, { short: TierRates; long: TierRates }>;

interface CachedModel {
  modelName: string;
  // Compiled at cache-load time, or null when the catalogue pattern cannot compile.
  matcher: RegExp | null;
  // Multiplier for a regional Bedrock id. Null means the card is the price.
  regionalPremium: number | null;
  prices: ModelPricing;
  // The row's Fast and Flex rates, short and long. Empty for a row without them.
  tierRates: TierCards;
}

/** The Fast and Flex rates among a row's price rows (usage type → rate). */
function tierRatesFrom(priceMap: Record<string, number>): TierCards {
  const pick = (suffix: string): TierRates => {
    const rates: TierRates = {};
    for (const key of TIER_RATE_KEYS) {
      const rate = priceMap[`${key}${suffix}`];
      if (rate != null) rates[key] = rate;
    }
    return rates;
  };
  return {
    priority: { short: pick("Priority"), long: pick("Priority_long") },
    flex: { short: pick("Flex"), long: pick("Flex_long") },
  };
}

/**
 * `pricing` on `tier`: each category uses the tier's rate where the row lists one
 * and keeps its Standard rate otherwise, on the short card and on the long card.
 */
function onServiceTier(pricing: ModelPricing, rates: TierCards[ServiceTier]): ModelPricing {
  return {
    ...pricing,
    ...rates.short,
    long:
      pricing.long == null
        ? null
        : { ...pricing.long, prices: { ...pricing.long.prices, ...rates.long } },
  };
}

// Bedrock regional and country profiles. global. is the base endpoint.
// Same list as _REGIONAL_PREFIXES in the Python worker.
export const REGIONAL_PREFIXES = ["us", "eu", "apac", "jp", "au", "in", "ca"] as const;
const REGIONAL_PROFILE = new RegExp(`^(?:${REGIONAL_PREFIXES.join("|")})\\.`, "i");

/** True for a regional or country Bedrock profile ID (us., eu., in., ...). */
export function isRegionalProfileId(modelId: string): boolean {
  return REGIONAL_PROFILE.test(modelId);
}

// A Bedrock inference profile ARN ends with the profile ID the catalogue knows.
// Same pattern as _INFERENCE_PROFILE_ARN in the Python worker.
const INFERENCE_PROFILE_ARN = /^arn:aws[a-z-]*:bedrock:[a-z0-9-]*:(?:\d{12})?:inference-profile\//i;

/** The ID to look a model up by: an inference profile ARN's profile ID, else the model. */
function catalogueId(model: string): string {
  return model.replace(INFERENCE_PROFILE_ARN, "");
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
    tierRates: tierRatesFrom(priceMap),
  };
}

type FileRates = Record<string, number | null | undefined>;
export interface PriceFileRow {
  modelName: string;
  matchPattern: string;
  regionalPremium?: number | null;
  longContext?: { thresholdTokens: number; prices: FileRates } | null;
  prices: FileRates;
}

/**
 * The price file this build ships, read the way syncStandardPrices writes it to the
 * table. For a row with tier rates, priceReportedCall reads the served tier back
 * against the row's short Standard card here. It reprices from this file every call on
 * a row with a long-context card and every call read back as Fast or Flex. The model
 * resolver streams that card for a model a long-card row names, for a
 * bring-your-own-key model a row names, and for an OpenAI key's model that only
 * matches the pattern of a row with tier rates or a long card. A hosted model on a row
 * with only tier rates, such as gpt-5-mini, streams pi-ai's registry rates, which
 * equal the card; any other model streams the registry rates or zero.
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

function ratesFor(modelId: string, model: CachedModel, tier?: ServiceTier | null): ModelPricing {
  const prices = tier ? onServiceTier(model.prices, model.tierRates[tier]) : model.prices;
  const premium = model.regionalPremium;
  // 0 is unset, matching Python's `if not premium`. A cleared column must not price at $0.
  if (!premium || !isRegionalProfileId(modelId)) return prices;
  return {
    input: prices.input * premium,
    output: prices.output * premium,
    cacheRead: scaleRate(prices.cacheRead, premium),
    cacheWrite: scaleRate(prices.cacheWrite, premium),
    cacheWrite1h: scaleRate(prices.cacheWrite1h, premium),
    long: scaleLong(prices.long, premium),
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

function findRates(
  models: CachedModel[],
  model: string,
  serviceTier?: ServiceTier | null,
): ModelPricing | null {
  const modelId = catalogueId(model);
  // Exact match
  const exact = models.find((m) => m.modelName === modelId);
  if (exact) return ratesFor(modelId, exact, serviceTier);

  // Regex fallback — catches provider-prefixed and Bedrock/Vertex-style aliases
  // (e.g. "anthropic/claude-opus-5", "us.anthropic.claude-opus-5-v1:0").
  for (const m of models) {
    if (m.matcher?.test(modelId)) return ratesFor(modelId, m, serviceTier);
  }

  return null;
}

/**
 * Look up pricing for a model by name.
 * Tries exact match on modelName first, then regex matchPattern fallback.
 * Returns prices in USD per token, or null if not found. With a service tier, the
 * card carries that tier's rates where the row lists them (Standard otherwise).
 *
 * The price file this build ships is searched first. The price table is read only for
 * a model the file does not cover, such as a row a later file dropped. Each process
 * loads the table once and reloads it only after its own sync, so for a row the file
 * has, the table can still hold an older card, or no row at all.
 */
export async function getModelPricing(
  modelId: string,
  serviceTier?: ServiceTier | null,
): Promise<ModelPricing | null> {
  return (
    findRates(fileModels, modelId, serviceTier) ??
    findRates(await loadCache(), modelId, serviceTier)
  );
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
  serviceTier: ServiceTier | null = null,
): Promise<number> {
  const pricing = await getModelPricing(modelId, serviceTier);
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
 * The shipped price file's row for `modelId`, found as getModelPricing finds one: the
 * exact name, else the first row whose match pattern accepts it (a dated snapshot such
 * as gpt-5.4-2026-03-05, or a prefixed id such as openai/gpt-5.4).
 */
export function priceFileRow(model: string): PriceFileRow | undefined {
  const modelId = catalogueId(model);
  const rows = standardModels as PriceFileRow[];
  const exact = rows.find((row) => row.modelName === modelId);
  if (exact) return exact;
  // fileModels holds the same rows in the same order, with their patterns compiled.
  const matched = fileModels.findIndex((m) => m.matcher?.test(modelId));
  return matched < 0 ? undefined : rows[matched];
}

/** Whether a price-file row lists a Fast or Flex rate, on its short or long card. */
export function hasTierRates(row: PriceFileRow): boolean {
  return [row.prices, row.longContext?.prices ?? {}].some((rates) =>
    Object.entries(rates).some(([key, rate]) => rate != null && /(?:Priority|Flex)$/.test(key)),
  );
}

// pi-ai prices an OpenAI Responses call on the model's flat rates, then multiplies
// every category by the served tier's factor (openai-responses.js in pi-ai 0.74 and
// 0.80): 0.5 for flex, 2 for priority (2.5 on gpt-5.5). That product is the only
// place the served tier reaches us. These versions give a response that says "fast"
// no factor, so such a call reads as Standard.
const PI_AI_TIER_FACTORS: ReadonlyArray<[number, ServiceTier]> = [
  [0.5, "flex"],
  [2, "priority"],
  [2.5, "priority"],
];

/**
 * The service tier a call on a row with tier rates was served on, read back from its
 * streamed total. Such a row streams its short Standard card (see model-resolver.ts),
 * so the total is that card's cost times pi-ai's tier factor, which is the same on
 * every row whatever the row's own tier rates are. Null (Standard) for a factor of 1,
 * an unknown factor, or a call with no cost.
 */
function servedTier(row: PriceFileRow, call: ReportedCall): ServiceTier | null {
  const p = row.prices;
  const cacheWrite = call.cacheWrite ?? 0;
  const cacheWrite1h = Math.min(call.cacheWrite1h ?? 0, cacheWrite);
  // pi-ai's own formula (calculateCost in pi-ai's models.js), 1-hour writes included.
  const standard =
    call.input * (p.input ?? 0) +
    call.output * (p.output ?? 0) +
    (call.cacheRead ?? 0) * (p.cacheRead ?? 0) +
    (cacheWrite - cacheWrite1h) * (p.cacheWrite ?? 0) +
    cacheWrite1h * 2 * (p.input ?? 0);
  if (!(standard > 0) || !(call.cost > 0)) return null;
  const factor = call.cost / standard;
  for (const [known, tier] of PI_AI_TIER_FACTORS) {
    if (Math.abs(factor - known) <= known * 1e-6) return tier;
  }
  return null;
}

/**
 * Keep a positive reported cost. Otherwise price this one call from the catalogue.
 *
 * The call's row is found as getModelPricing finds it. A row with a long-context card
 * is always priced from the catalogue, and a row with tier rates is whenever a Fast or
 * Flex factor is read back, on the tier the call was served on: the streamed total is
 * only the short Standard card's cost times pi-ai's tier factor, which is wrong past
 * the threshold and for any tier rate that is not that multiple of Standard (gpt-4o's
 * Fast input is 1.7 times Standard, pi-ai's factor 2).
 */
export async function priceReportedCall(modelId: string, call: ReportedCall): Promise<number> {
  const row = priceFileRow(modelId);
  const tier = row && hasTierRates(row) ? servedTier(row, call) : null;
  if (call.cost > 0 && row?.longContext == null && tier == null) return call.cost;
  return calculateCost(
    modelId,
    call.input,
    call.output,
    call.cacheRead ?? 0,
    call.cacheWrite ?? 0,
    call.cacheWrite1h ?? 0,
    tier,
  );
}
