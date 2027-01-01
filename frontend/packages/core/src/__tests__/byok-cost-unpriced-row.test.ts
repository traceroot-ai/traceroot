import { describe, expect, it, vi } from "vitest";

// A catalogue row can omit a rate (the price type allows it). The shipped file has no such
// row today, so a stand-in file with one covers the zero fallback for a regional BYOK ID.
vi.mock("../standard-model-prices.json", () => ({
  default: [
    {
      modelName: "us.moonshotai.kimi-k3",
      matchPattern: "(?i)^(us\\.)?moonshotai\\.kimi-k3$",
      regionalPremium: 1.1,
      prices: { cacheRead: 3e-7 },
    },
  ],
}));

vi.mock("../lib/prisma", () => ({
  prisma: { modelProvider: { findUnique: vi.fn(), findMany: vi.fn() } },
}));
vi.mock("../lib/encryption", () => ({ decryptKey: vi.fn() }));

import { resolvePiModel } from "../model-resolver.ts";

describe("BYOK run cost for a regional row without every rate", () => {
  it("prices a rate the row omits at zero and still scales the ones it has", () => {
    const model = resolvePiModel("us.moonshotai.kimi-k3", {
      adapter: "amazon-bedrock",
      key: "test-key",
      baseUrl: null,
      config: null,
    });
    expect(model.cost.input).toBe(0);
    expect(model.cost.output).toBe(0);
    expect(model.cost.cacheRead).toBeCloseTo(0.33, 9);
    expect(model.cost.cacheWrite).toBe(0);
  });
});
