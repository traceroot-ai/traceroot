import { expect, it, vi } from "vitest";
import { getOffer, normalizeCode, checkoutExpiry, validateOffer } from "../offers.ts";
import type Stripe from "stripe";

it("keeps punctuation significant and accepts only ASCII identifiers", () => {
  expect(normalizeCode(" a-B.9_x ")).toBe("A-B.9_X");
  for (const bad of ["", "ß", "x y", "a".repeat(129)]) expect(() => normalizeCode(bad)).toThrow();
});
it("accepts the last second and bounds Session lifetime at 30–60 minutes", () => {
  for (const [remaining, duration] of [
    [1, 1800],
    [2400, 2400],
    [7200, 3600],
  ])
    expect(checkoutExpiry(1000, 1000 + remaining)).toBe(1000 + duration);
  expect(() => checkoutExpiry(1000, 1000)).toThrow();
});
const coupon = {
  valid: true,
  duration: "repeating",
  duration_in_months: 2,
  percent_off: 100,
  applies_to: { products: ["base"] },
};
const price = {
  active: true,
  product: "base",
  currency: "usd",
  recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  tiers: [{ flat_amount: 3000 }],
};
const meter = {
  ...price,
  product: "meter",
  recurring: { ...price.recurring, usage_type: "metered" },
};
function check(changes = {}, base = price) {
  return validateOffer(
    "starter",
    { ...coupon, ...changes } as Stripe.Coupon,
    base as Stripe.Price,
    [meter as Stripe.Price],
  );
}
it("uses quantity one and rejects an ambiguous discount", () => {
  expect(check()).toMatchObject({ due: 0, regular: 3000, months: 2, percent: 100 });
  expect(check({ percent_off: 20 })).toMatchObject({ due: 2400, percent: 20 });
  expect(check({ percent_off: null, amount_off: 3000, currency: "usd" })).toMatchObject({
    due: 0,
    regular: 3000,
    percent: 100,
    months: 2,
  });
  for (const change of [
    { valid: false },
    { metadata: { plan: "pro" } },
    { applies_to: { products: ["meter", "base"] } },
    { redeem_by: 1 },
    { max_redemptions: 2, times_redeemed: 2 },
    { percent_off: null, amount_off: 3000, currency: "eur" },
    { percent_off: null, amount_off: 3500, currency: "usd" },
    { percent_off: 20, amount_off: 600, currency: "usd" },
  ])
    expect(() => check(change)).toThrow();
  expect(() => check({}, { ...price, product: "meter" })).toThrow();
});

it("reads the configured product and every meter and fails closed on missing prices", async () => {
  const { PLANS } = await import("../plans.ts");
  const { METERED_PRICE_ENV_VARS } = await import("../subscriptionItems.ts");
  const provider = await import("../stripe.ts");
  const retrieve = vi.fn(async (id: string) => (id === "plan" ? price : meter));
  vi.spyOn(provider, "getStripeOrThrow").mockReturnValue({
    coupons: { retrieve: async () => coupon },
    prices: { retrieve },
  } as unknown as Stripe);
  const previous = PLANS.starter.billingPriceId;
  try {
    PLANS.starter.billingPriceId = "plan";
    for (const name of METERED_PRICE_ENV_VARS) vi.stubEnv(name, name);
    expect((await getOffer("starter", "discount")).terms.due).toBe(0);
    expect(retrieve.mock.calls.map(([id]) => id)).toEqual(["plan", ...METERED_PRICE_ENV_VARS]);
    vi.stubEnv(METERED_PRICE_ENV_VARS[0], undefined);
    await expect(getOffer("starter", "discount")).rejects.toThrow();
    await expect(getOffer("other", "discount")).rejects.toThrow();
  } finally {
    PLANS.starter.billingPriceId = previous;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});
