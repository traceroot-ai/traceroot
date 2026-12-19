import { prisma } from "../lib/prisma.ts";
import { registerCacheClear } from "./sync-standard-prices.ts";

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
const REGIONAL_PROFILE = new RegExp(`^(?:${REGIONAL_PREFIXES.join("|")})\\.`, "i");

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

let cache: CachedModel[] | null = null;

function clearCache(): void {
  cache = null;
}

// Register with sync module so cache is invalidated after sync
registerCacheClear(clearCache);

async function loadCache(): Promise<CachedModel[]> {
  if (cache) return cache;

  // Ordered by modelName to match the worker's `ORDER BY m.model_name` (pricing.py),
  // so the two sides read the catalogue the same way. Ranking below is what makes the
  // answer correct rather than merely consistent: both runtimes agreeing on the first
  // pattern that matches would still pick `claude-sonnet-4` for `claude-sonnet-4-6`.
  const models = await prisma.standardModel.findMany({
    include: { prices: true },
    orderBy: { modelName: "asc" },
  });

  cache = models.map((m) => {
    const priceMap: Record<string, number> = {};
    for (const p of m.prices) {
      priceMap[p.usageType] = Number(p.price);
    }
    const threshold = m.longContextThreshold ?? null;
    return {
      modelName: m.modelName,
      matcher: compileMatchPattern(m.matchPattern, m.modelName),
      regionalPremium: m.regionalPremium == null ? null : Number(m.regionalPremium),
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
  if (!premium || !REGIONAL_PROFILE.test(modelId)) return model.prices;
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

/**
 * Gateway / router prefixes stripped before the second matching pass.
 *
 * Every catalogue pattern hand-encodes which prefixes it tolerates, so coverage
 * drifts between siblings and no entry accepts the router prefixes real
 * deployments emit. Normalizing once here fixes every row at the same time.
 *
 * Keep in sync with GATEWAY_PREFIXES in backend/worker/tokens/types.py — the two
 * lookups must agree on what a model id means. The Python test
 * tests/worker/tokens/test_gateway_prefix_parity.py fails if they drift.
 *
 * Hosts that serve open models at their own rates (groq, together_ai,
 * fireworks_ai) are left out on purpose, as in the worker: stripping them would
 * bill their ids at the model vendor's first-party price.
 */
export const GATEWAY_PREFIXES = new Set([
  "amazon_bedrock",
  "anthropic",
  "azure",
  "azure_ai",
  "bedrock",
  "bedrock_converse",
  "deepseek",
  "gemini",
  "google",
  "googleai",
  "litellm",
  "litellm_proxy",
  "mistral",
  "mistralai",
  "models",
  "moonshot",
  "moonshotai",
  "openai",
  "openrouter",
  "portkey",
  "vertex_ai",
  "vertexai",
  "x-ai",
  "xai",
  "z-ai",
  "zai",
]);

// Chained prefixes in the wild are at most two deep ("openrouter/anthropic/…").
const MAX_PREFIX_DEPTH = 3;

/**
 * Drop leading gateway/router segments from a model id.
 *
 * `openrouter/anthropic/claude-opus-4-8` -> `claude-opus-4-8`.
 *
 * Only segments in GATEWAY_PREFIXES are removed, so an id whose first segment is
 * part of the model's real name is returned untouched. Bedrock's
 * `us.anthropic.claude-…` and Vertex's `model@date` forms are distinct id shapes
 * rather than slash prefixes and pass through unchanged.
 */
export function stripGatewayPrefixes(modelId: string): string {
  let current = modelId;
  for (let depth = 0; depth < MAX_PREFIX_DEPTH; depth++) {
    const separator = current.indexOf("/");
    if (separator === -1) break;
    const head = current.slice(0, separator);
    const tail = current.slice(separator + 1);
    if (!tail || !GATEWAY_PREFIXES.has(head.toLowerCase())) break;
    current = tail;
  }
  return current;
}

function matchPricing(models: CachedModel[], modelId: string): ModelPricing | null {
  // Exact match
  const exact = models.find((m) => m.modelName === modelId);
  if (exact) return ratesFor(modelId, exact);

  // Regex fallback, catching provider-prefixed and Bedrock/Vertex-style aliases such as
  // "anthropic/claude-opus-5" or "us.anthropic.claude-opus-5-v1:0".
  //
  // Most specific wins rather than first seen. Several patterns carry an optional
  // version tail, so a predecessor subsumes its successors: claude-sonnet-4's pattern
  // also matches claude-sonnet-4-5 and claude-sonnet-4-6. Taking the first match would
  // make the answer depend on row order, and the two runtimes do not agree on that.
  // A longer modelName is the more specific entry, with the name breaking ties.
  // Mirrors _match_specificity in backend/worker/tokens/pricing.py.
  let best: CachedModel | null = null;
  for (const m of models) {
    if (!m.matcher?.test(modelId)) continue;
    if (
      best === null ||
      m.modelName.length > best.modelName.length ||
      (m.modelName.length === best.modelName.length && m.modelName > best.modelName)
    ) {
      best = m;
    }
  }

  return best ? ratesFor(modelId, best) : null;
}

/**
 * Look up pricing for a model by name.
 * Tries exact match on modelName first, then regex matchPattern fallback.
 * Returns prices in USD per token, or null if not found.
 *
 * The id is matched as given first, so any pattern that deliberately recognises a
 * prefixed form keeps winning exactly as before. Only when nothing matches are
 * gateway prefixes stripped and the passes retried, so the prefix fallback can turn
 * a null into a price but never change a price that already resolved.
 *
 * The specificity ranking in matchPricing can re-resolve an id that already matched:
 * a dated id such as `claude-sonnet-4-5-20250929` moves from the `claude-sonnet-4`
 * entry to its own. Surrounding whitespace is dropped first, as the worker does.
 */
export async function getModelPricing(rawModelId: string): Promise<ModelPricing | null> {
  const models = await loadCache();
  const modelId = rawModelId.trim();

  const direct = matchPricing(models, modelId);
  if (direct) return direct;

  const bare = stripGatewayPrefixes(modelId);
  return bare === modelId ? null : matchPricing(models, bare);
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

export interface ReportedCall {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  /** Provider or stream total. 0 means this call still needs the price file. */
  cost: number;
}

/** Keep a positive reported cost. Otherwise price this one call from the catalogue. */
export async function priceReportedCall(modelId: string, call: ReportedCall): Promise<number> {
  if (call.cost > 0) return call.cost;
  return calculateCost(
    modelId,
    call.input,
    call.output,
    call.cacheRead ?? 0,
    call.cacheWrite ?? 0,
    call.cacheWrite1h ?? 0,
  );
}
