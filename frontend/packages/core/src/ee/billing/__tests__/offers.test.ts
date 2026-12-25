import { expect, it } from "vitest";
import { normalizeCode, checkoutExpiry, validateOffer } from "../offers.ts";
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
  expect(check()).toMatchObject({ due: 0, regular: 3000, months: 2 });
  expect(check({ percent_off: 20 })).toMatchObject({ due: 2400 });
  for (const change of [
    { valid: false },
    { metadata: { plan: "pro" } },
    { applies_to: { products: ["meter", "base"] } },
    { redeem_by: 1 },
    { max_redemptions: 2, times_redeemed: 2 },
  ])
    expect(() => check(change)).toThrow();
  expect(() => check({}, { ...price, product: "meter" })).toThrow();
});
