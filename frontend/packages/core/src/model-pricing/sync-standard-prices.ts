import { prisma } from "../lib/prisma.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };

// OpenAI Fast (reported as "priority") and Flex rates: the Standard key with the tier
// as a suffix, e.g. inputPriority or cacheReadFlex. Each is synced as its own usage
// type, like the Standard keys; the Python worker picks them by the call's tier.
type ServiceTierRates = Partial<
  Record<`${"input" | "output" | "cacheRead" | "cacheWrite"}${"Priority" | "Flex"}`, number | null>
>;

interface StandardModelEntry {
  id: string;
  modelName: string;
  matchPattern: string;
  provider: string;
  // Set on Claude 4.5+ cards. Applied to regional Bedrock ids, not to global.
  regionalPremium?: number;
  // Present when a prompt over thresholdTokens is billed on a second rate card. A
  // provider that bills it from a size itself ("reaches 200K") sets one below it.
  longContext?: {
    thresholdTokens: number;
    prices: {
      input?: number | null;
      output?: number | null;
      cacheRead?: number | null;
      cacheWrite?: number | null;
      cacheWrite1h?: number | null;
    } & ServiceTierRates;
  };
  prices: {
    input: number;
    output: number;
    cacheRead: number | null;
    cacheWrite: number | null;
    // Optional 1-hour cache-write rate; synced generically via Object.entries.
    cacheWrite1h?: number | null;
  } & ServiceTierRates;
}

/**
 * Upsert all models from standard-model-prices.json into the database.
 * Idempotent — safe to call on every startup.
 *
 * Requires `prisma generate` after schema changes and `prisma migrate deploy`
 * to create the standard_models / standard_model_prices tables.
 */
export async function syncStandardPrices(): Promise<void> {
  if (!prisma.standardModel) {
    throw new Error(
      "prisma.standardModel is undefined — run `prisma generate` to regenerate the client after schema changes",
    );
  }

  const entries = standardModels as StandardModelEntry[];

  for (const entry of entries) {
    // Build price rows for non-null prices
    const priceRows: { usageType: string; price: number }[] = [];
    for (const [usageType, price] of Object.entries(entry.prices)) {
      if (price !== null) {
        priceRows.push({ usageType, price });
      }
    }
    if (entry.longContext) {
      for (const [usageType, price] of Object.entries(entry.longContext.prices)) {
        if (price != null) {
          priceRows.push({ usageType: `${usageType}_long`, price });
        }
      }
    }

    // Wrap in transaction to avoid a race window where prices are deleted but not yet recreated
    await prisma.$transaction(async (tx) => {
      const model = await tx.standardModel.upsert({
        where: { modelName: entry.modelName },
        create: {
          id: entry.id,
          modelName: entry.modelName,
          matchPattern: entry.matchPattern,
          provider: entry.provider,
          regionalPremium: entry.regionalPremium ?? null,
          longContextThreshold: entry.longContext?.thresholdTokens ?? null,
          prices: {
            create: priceRows.map((r) => ({
              usageType: r.usageType,
              price: r.price,
            })),
          },
        },
        update: {
          matchPattern: entry.matchPattern,
          provider: entry.provider,
          regionalPremium: entry.regionalPremium ?? null,
          longContextThreshold: entry.longContext?.thresholdTokens ?? null,
          prices: {
            deleteMany: {},
          },
        },
      });

      // Recreate prices after update (deleteMany above only runs on update path)
      const existing = await tx.standardModelPrice.count({
        where: { modelId: model.id },
      });
      if (existing === 0) {
        await tx.standardModelPrice.createMany({
          data: priceRows.map((r) => ({
            modelId: model.id,
            usageType: r.usageType,
            price: r.price,
          })),
        });
      }
    });
  }

  // Invalidate in-memory cache
  clearPricingCache();

  console.log(`[ModelPricing] Synced ${entries.length} standard models to database`);
}

// Re-export cache invalidation for use by lookup module
let _clearCache: (() => void) | null = null;

export function registerCacheClear(fn: () => void): void {
  _clearCache = fn;
}

function clearPricingCache(): void {
  _clearCache?.();
}
