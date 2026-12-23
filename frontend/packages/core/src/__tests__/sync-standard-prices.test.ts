import { beforeEach, describe, expect, it, vi } from "vitest";

const upsert = vi.hoisted(() =>
  vi.fn(async (args: { create: { id: string } }) => ({ id: args.create.id })),
);
const count = vi.hoisted(() => vi.fn(async () => 0));
const createMany = vi.hoisted(() =>
  vi.fn(async (_args: { data: { modelId: string; usageType: string; price: number }[] }) => ({
    count: 0,
  })),
);

vi.mock("../lib/prisma", () => ({
  prisma: {
    standardModel: { upsert },
    standardModelPrice: { count, createMany },
    $transaction: async (
      fn: (tx: {
        standardModel: { upsert: typeof upsert };
        standardModelPrice: { count: typeof count; createMany: typeof createMany };
      }) => Promise<unknown>,
    ) =>
      fn({
        standardModel: { upsert },
        standardModelPrice: { count, createMany },
      }),
  },
}));

import { syncStandardPrices } from "../model-pricing/sync-standard-prices.ts";

type UpsertArgs = {
  create: {
    modelName: string;
    regionalPremium: number | null;
    longContextThreshold: number | null;
    prices: { create: { usageType: string; price: number }[] };
  };
  update: { regionalPremium: number | null; longContextThreshold: number | null };
};

beforeEach(() => {
  upsert.mockClear();
  count.mockClear();
  createMany.mockClear();
});

describe("syncStandardPrices", () => {
  it("writes the regional premium on create and on update", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await syncStandardPrices();

    const calls = upsert.mock.calls.map((call) => call[0] as unknown as UpsertArgs);
    const sonnet46 = calls.find((args) => args.create.modelName === "claude-sonnet-4-6");
    expect(sonnet46?.create.regionalPremium).toBe(1.1);
    expect(sonnet46?.update.regionalPremium).toBe(1.1);

    const sonnet4 = calls.find((args) => args.create.modelName === "claude-sonnet-4");
    expect(sonnet4?.create.regionalPremium).toBeNull();
    expect(sonnet4?.update.regionalPremium).toBeNull();
  });

  it("writes the long-context threshold and the long rate rows", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await syncStandardPrices();

    const calls = upsert.mock.calls.map((call) => call[0] as unknown as UpsertArgs);
    const haiku = calls.find((args) => args.create.modelName === "claude-haiku-5-5");
    expect(haiku).toBeDefined();
    expect(haiku?.create.longContextThreshold).toBe(100_000);
    expect(haiku?.update.longContextThreshold).toBe(100_000);
    expect(haiku?.create.regionalPremium).toBe(1.1);
    const types = haiku?.create.prices.create.map((row) => row.usageType);
    expect(types).toContain("input_long");
    expect(types).toContain("cacheWrite1h_long");

    // The update path deletes the old rows and writes them back with createMany.
    // Checking only the nested create would miss a regression that dropped the long rows there.
    const written = createMany.mock.calls.flatMap((call) => call[0].data);
    const haikuRows = written.filter((row) => row.modelId === "tr-claude-haiku-5-5");
    expect(haikuRows.map((row) => row.usageType)).toEqual(
      expect.arrayContaining(["input_long", "cacheWrite1h_long"]),
    );

    const older = calls.find((args) => args.create.modelName === "claude-haiku-4-5");
    expect(older?.create.longContextThreshold).toBeNull();
    expect(older?.create.regionalPremium).toBe(1.1);
    expect(older?.create.prices.create.map((row) => row.usageType)).not.toContain("input_long");
    const olderRows = written.filter((row) => row.modelId === "tr-claude-haiku-4-5");
    expect(olderRows.map((row) => row.usageType)).not.toContain("input_long");
  });

  it("writes the OpenAI service-tier rates as their own rows, short and long", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await syncStandardPrices();

    const calls = upsert.mock.calls.map((call) => call[0] as unknown as UpsertArgs);
    const sol = calls.find((args) => args.create.modelName === "gpt-5.6-sol");
    const rates = Object.fromEntries(
      (sol?.create.prices.create ?? []).map((row) => [row.usageType, row.price]),
    );
    // Fast is "priority" in OpenAI's responses: $10 / $60 per 1M short, $20 / $90 long.
    expect(rates).toMatchObject({
      input: 0.000005,
      inputPriority: 0.00001,
      outputPriority: 0.00006,
      cacheWriteFlex: 0.000003125,
      input_long: 0.00001,
      inputPriority_long: 0.00002,
      outputPriority_long: 0.00009,
      cacheReadFlex_long: 0.0000005,
    });

    // The update path writes the same rows back with createMany.
    const written = createMany.mock.calls.flatMap((call) => call[0].data);
    const solRows = written.filter((row) => row.modelId === "tr-gpt-5-6-sol");
    expect(solRows.map((row) => row.usageType)).toEqual(
      expect.arrayContaining(["inputPriority", "cacheReadFlex", "outputFlex_long"]),
    );

    // A row OpenAI lists no tier rates for writes none.
    const nano = calls.find((args) => args.create.modelName === "gpt-5-nano");
    const nanoTypes = nano?.create.prices.create.map((row) => row.usageType) ?? [];
    expect(nanoTypes.length).toBeGreaterThan(0);
    expect(nanoTypes.filter((type) => /(Priority|Flex)(_long)?$/.test(type))).toEqual([]);
  });
});
