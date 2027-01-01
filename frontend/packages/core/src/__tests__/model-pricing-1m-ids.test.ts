import { describe, expect, it, vi } from "vitest";

// The shipped price file is searched first; the table adds nothing here.
vi.mock("../lib/prisma", () => ({
  prisma: { standardModel: { findMany: vi.fn().mockResolvedValue([]) } },
}));

import { calculateCostFromPricing, getModelPricing } from "../model-pricing/index.ts";
import standardModels from "../standard-model-prices.json" with { type: "json" };

// A trailing [1m] is how Claude Code and the Claude Agent SDK ask for the 1M context
// window. Claude Code 2.1.301 and older also report the session's model and its
// per-model usage under that ID. Anthropic bills these models' 1M window at their own
// rates (Haiku 5.5 by prompt length, as its long card does), so the [1m] ID prices
// exactly as the ID without it. The GovCloud rows of these models have their own card
// and take [1m] the same way. Same list as ONE_M_BASE_IDS in the worker's tests.
const BASE_IDS = [
  "claude-opus-5-5",
  "anthropic/claude-opus-5-5",
  "claude-opus-5.5",
  "global.anthropic.claude-opus-5-5",
  "us.anthropic.claude-opus-5-5",
  "claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-5",
  "claude-sonnet-5.5",
  "global.anthropic.claude-sonnet-5-5",
  "eu.anthropic.claude-sonnet-5-5",
  "claude-sonnet-5",
  "anthropic/claude-sonnet-5",
  "us.anthropic.claude-sonnet-5-20260601-v1:0",
  "claude-haiku-5-5",
  "anthropic/claude-haiku-5-5",
  "us.anthropic.claude-haiku-5-5",
  "us-gov.anthropic.claude-opus-5-5",
  "us-gov.anthropic.claude-sonnet-5-5",
  "us-gov.anthropic.claude-sonnet-5",
  "us-gov.anthropic.claude-haiku-5-5",
];

const ONE_M = "(\\[1m\\])?";
const ONE_M_MODELS = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-haiku-5-5",
];
const GOV_ROWS = ONE_M_MODELS.map((model) => `us-gov.anthropic.${model}`);

function compile(pattern: string): RegExp {
  return new RegExp(pattern.replace(/^\(\?i\)/, ""), "i");
}

describe("getModelPricing — [1m] IDs", () => {
  it.each(BASE_IDS)("prices %s[1m] as the ID without it", async (base) => {
    const card = await getModelPricing(base);
    expect(card).not.toBeNull();
    expect(await getModelPricing(`${base}[1m]`)).toEqual(card);
  });

  it("keeps the regional premium on a regional [1m] ID", async () => {
    const regional = await getModelPricing("us.anthropic.claude-opus-5-5[1m]");
    const card = await getModelPricing("claude-opus-5-5");
    expect(regional!.input).toBeCloseTo(card!.input * 1.1, 15);
    expect(regional!.output).toBeCloseTo(card!.output * 1.1, 15);
  });

  it.each(GOV_ROWS)("prices %s[1m] at its GovCloud card", async (row) => {
    const govcloud = await getModelPricing(row);
    const commercial = await getModelPricing(row.replace("us-gov.anthropic.", ""));
    expect(govcloud).not.toBeNull();
    expect(await getModelPricing(`${row}[1m]`)).toEqual(govcloud);
    expect(govcloud!.input).not.toBeCloseTo(commercial!.input, 15);
  });

  it("bills a long Haiku 5.5 [1m] prompt on the long card", async () => {
    const card = await getModelPricing("claude-haiku-5-5[1m]");
    expect(calculateCostFromPricing(card!, 150_000, 2_000)).toBeCloseTo(0.08, 12);
  });

  it("adds only [1m] IDs, each priced as the ID without it", async () => {
    const names = standardModels.map((row) => row.modelName);
    const prefixes = [
      "",
      "anthropic/",
      "anthropic.",
      "global.anthropic.",
      "us.anthropic.",
      "us-gov.anthropic.",
    ];
    const known = [...BASE_IDS, ...names.flatMap((name) => prefixes.map((p) => p + name))];
    const ids = [...known, ...known.map((id) => `${id}[1m]`)];
    const rows = standardModels.filter((row) => row.matchPattern.includes(ONE_M));
    expect(rows.map((row) => row.modelName)).toEqual(
      expect.arrayContaining([...ONE_M_MODELS, ...GOV_ROWS]),
    );
    for (const row of rows) {
      const withGroup = compile(row.matchPattern);
      const without = compile(row.matchPattern.split(ONE_M).join(""));
      for (const id of ids.filter((id) => withGroup.test(id) && !without.test(id))) {
        expect(id.endsWith("[1m]")).toBe(true);
        const base = id.slice(0, -"[1m]".length);
        expect(await getModelPricing(id)).toEqual(await getModelPricing(base));
      }
    }
  });
});
