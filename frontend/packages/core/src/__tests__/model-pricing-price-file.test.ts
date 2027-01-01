import { afterEach, describe, expect, it, vi } from "vitest";
import standardModels from "../standard-model-prices.json" with { type: "json" };

// A process prices a long-context model's calls from the catalogue. Its copy of the
// price table is loaded once, at its first lookup, and reloaded only after its own
// sync; the detector worker never syncs. These tests load a fresh module per case,
// as a fresh process would, with `findMany` standing for the table it reads.

type Rates = Record<string, number | null | undefined>;
interface FileRow {
  modelName: string;
  matchPattern: string;
  regionalPremium?: number | null;
  longContext?: { thresholdTokens: number; prices: Rates } | null;
  prices: Rates;
}
const file = standardModels as FileRow[];
const fileRow = (name: string) => file.find((row) => row.modelName === name)!;

const priceRows = (rates: Rates | undefined, suffix = "") =>
  Object.entries(rates ?? {}).flatMap(([usageType, price]) =>
    price == null ? [] : [{ usageType: `${usageType}${suffix}`, price }],
  );

/** A row as syncStandardPrices writes it; `withoutLongCard` is the row before a release added the card. */
function tableRow(row: FileRow, { withoutLongCard = false } = {}) {
  return {
    modelName: row.modelName,
    matchPattern: row.matchPattern,
    regionalPremium: row.regionalPremium ?? null,
    longContextThreshold: withoutLongCard ? null : (row.longContext?.thresholdTokens ?? null),
    prices: [
      ...priceRows(row.prices),
      ...(withoutLongCard ? [] : priceRows(row.longContext?.prices, "_long")),
    ],
  };
}

async function processReading(findMany: ReturnType<typeof vi.fn>, opts: { file?: unknown[] } = {}) {
  vi.resetModules();
  vi.doMock("../lib/prisma", () => ({ prisma: { standardModel: { findMany } } }));
  if (opts.file) vi.doMock("../standard-model-prices.json", () => ({ default: opts.file }));
  return import("../model-pricing/lookup.ts");
}

// The whole query the table fallback must make: every model with its price rows. Without
// `include` each model comes back with no prices and is priced at $0.
const TABLE_QUERY = { include: { prices: true } };

afterEach(() => {
  vi.doUnmock("../standard-model-prices.json");
});

describe("priceReportedCall — the table copy is older than the price file", () => {
  const sol = fileRow("gpt-5.6-sol");
  const haiku = fileRow("claude-haiku-5-5");
  // 300K + 5K output is past gpt-5.6-sol's 272K threshold; the stream reported 0.
  const longCall = { input: 300_000, output: 5_000, cost: 0 };
  const shortCall = { input: 1_000, output: 100, cost: 0 };
  const longCost =
    longCall.input * sol.longContext!.prices.input! +
    longCall.output * sol.longContext!.prices.output!;

  it("prices a long prompt on the file's long card when the table row predates the card", async () => {
    const findMany = vi.fn().mockResolvedValue([tableRow(sol, { withoutLongCard: true })]);
    const { priceReportedCall } = await processReading(findMany);

    expect(await priceReportedCall("gpt-5.6-sol", longCall)).toBeCloseTo(longCost, 12);
  });

  it("does not read the table for a file row, before or after another process syncs it", async () => {
    const findMany = vi.fn().mockResolvedValue([tableRow(sol, { withoutLongCard: true })]);
    const { priceReportedCall } = await processReading(findMany);
    expect(await priceReportedCall("gpt-5.6-sol", longCall)).toBeCloseTo(longCost, 12);

    findMany.mockResolvedValue([tableRow(sol)]);
    expect(await priceReportedCall("gpt-5.6-sol", longCall)).toBeCloseTo(longCost, 12);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("prices a row the table does not have yet instead of recording $0", async () => {
    // A fresh install: the detector worker's first scan can run before any sync.
    const { priceReportedCall } = await processReading(vi.fn().mockResolvedValue([]));

    const expected =
      shortCall.input * haiku.prices.input! + shortCall.output * haiku.prices.output!;
    expect(expected).toBeGreaterThan(0);
    expect(await priceReportedCall("claude-haiku-5-5", shortCall)).toBeCloseTo(expected, 12);
    expect(await priceReportedCall("anthropic/claude-haiku-5-5", shortCall)).toBeCloseTo(
      expected,
      12,
    );
  });

  it("reprices a long call named by inference profile ARN like its profile ID", async () => {
    const { priceReportedCall } = await processReading(vi.fn().mockResolvedValue([]));
    const long = haiku.longContext!;
    // The caller's total is on the short card, so the long card must replace it.
    const call = { input: long.thresholdTokens + 1, output: 500, cost: 0.01 };
    const expected =
      (call.input * long.prices.input! + call.output * long.prices.output!) *
      haiku.regionalPremium!;
    const id = "us.anthropic.claude-haiku-5-5";
    const arn = `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${id}`;
    expect(await priceReportedCall(id, call)).toBeCloseTo(expected, 12);
    expect(await priceReportedCall(arn, call)).toBeCloseTo(expected, 12);
  });

  it("prices a file row when the table read fails", async () => {
    // Callers keep only a positive streamed total when the lookup throws: 0 here.
    const findMany = vi.fn().mockRejectedValue(new Error("connection refused"));
    const { priceReportedCall } = await processReading(findMany);

    expect(await priceReportedCall("claude-haiku-5-5", shortCall)).toBeGreaterThan(0);
    await expect(priceReportedCall("model-in-no-catalogue", shortCall)).rejects.toThrow(
      "connection refused",
    );
    // Only the model in neither reached the table.
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(TABLE_QUERY);
  });

  it("still prices a row only the table has", async () => {
    const retired = {
      modelName: "retired-model-x",
      matchPattern: "(?i)^retired-model-x$",
      prices: [
        { usageType: "input", price: 0.000001 },
        { usageType: "output", price: 0.000002 },
      ],
    };
    const findMany = vi.fn().mockResolvedValue([retired]);
    const { priceReportedCall } = await processReading(findMany);

    expect(await priceReportedCall("retired-model-x", shortCall)).toBeCloseTo(
      1_000 * 0.000001 + 100 * 0.000002,
      12,
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(TABLE_QUERY);
  });
});

describe("getModelPricing — the file gives the card the synced table gives", () => {
  it("matches the synced table for every row and alias shape in the file", async () => {
    const { getModelPricing: fromFile } = await processReading(
      vi.fn().mockRejectedValue(new Error("the table is not read for file rows")),
    );
    const tableFindMany = vi.fn().mockResolvedValue(file.map((row) => tableRow(row)));
    const { getModelPricing: fromTable } = await processReading(tableFindMany, { file: [] });

    for (const row of file) {
      expect(await fromFile(row.modelName), row.modelName).toEqual(await fromTable(row.modelName));
    }
    // Aliases go through the pattern and, for a regional profile, the premium.
    for (const id of [
      "anthropic/claude-haiku-5-5",
      "jp.anthropic.claude-haiku-5-5",
      "global.anthropic.claude-haiku-5-5",
      "openai/gpt-5.6-sol",
    ]) {
      const pricing = await fromFile(id);
      expect(pricing, id).not.toBeNull();
      expect(pricing, id).toEqual(await fromTable(id));
    }
    // One read of the table, with every model's price rows, for the whole process.
    expect(tableFindMany).toHaveBeenCalledTimes(1);
    expect(tableFindMany).toHaveBeenCalledWith(TABLE_QUERY);
  });
});
