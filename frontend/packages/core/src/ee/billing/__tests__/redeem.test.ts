import { afterEach, it, expect, vi } from "vitest";
import { ineligibleReason, matchesQuote } from "../redeem.ts";
import type Stripe from "stripe";

afterEach(() => vi.unstubAllEnvs());

const checkout = {
  status: "open",
  currency: "usd",
  amount_total: 0,
  payment_method_collection: "always",
  total_details: {
    amount_discount: 3000,
    breakdown: { discounts: [{ discount: { coupon: { id: "expected" } } }] },
  },
  line_items: {
    data: [
      { price: { id: "meter" } },
      { price: { id: "plan" }, quantity: 1, amount_subtotal: 3000, amount_total: 0 },
    ],
  },
};
it("fails closed on a missing, replaced or ineffective discount", () => {
  const match = (patch = {}) =>
    matchesQuote({ ...checkout, ...patch } as Stripe.Checkout.Session, "expected", {
      terms: { plan: "starter", regular: 3000, due: 0, months: 2, percent: 100 },
      priceId: "plan",
      meters: ["meter"],
    });
  expect(match()).toBe(true);
  for (const bad of [
    { total_details: { amount_discount: 3000 } },
    {
      total_details: {
        amount_discount: 3000,
        breakdown: { discounts: [{ discount: { coupon: { id: "other" } } }] },
      },
    },
    { line_items: { data: [checkout.line_items.data[1]] } },
    { line_items: { data: [checkout.line_items.data[1], { price: { id: "other" } }] } },
    { total_details: null },
    { total_details: { amount_discount: 0 } },
    { payment_method_collection: "if_required" },
    { currency: "eur" },
    { amount_total: 3000 },
    { allow_promotion_codes: true },
    { line_items: null },
    { status: "complete" },
  ])
    expect(match(bad)).toBe(false);
});

it("explains workspace ineligibility with plan-specific and role-specific messages", () => {
  vi.stubEnv("DEMO_WORKSPACE_ID", "demo-ws");
  expect(ineligibleReason(null, 0)).toBe("Admin role required.");
  expect(
    ineligibleReason({ id: "demo-ws", billingPlan: "free", billingSubscriptionId: null }, 0),
  ).toBe("Admin role required.");
  expect(
    ineligibleReason({ id: "w1", billingPlan: "enterprise", billingSubscriptionId: null }, 0),
  ).toBe("Already on Enterprise plan.");
  expect(
    ineligibleReason({ id: "w1", billingPlan: "pro", billingSubscriptionId: "sub_1" }, 0),
  ).toBe("Already on Pro plan.");
  expect(
    ineligibleReason({ id: "w1", billingPlan: "starter", billingSubscriptionId: "sub_1" }, 0),
  ).toBe("Already on Starter plan.");
  expect(
    ineligibleReason({ id: "w1", billingPlan: "custom", billingSubscriptionId: null }, 0),
  ).toBe("Already on custom plan.");
  expect(
    ineligibleReason({ id: "w1", billingPlan: "free", billingSubscriptionId: "sub_1" }, 0),
  ).toBe("Subscription already active.");
  expect(ineligibleReason({ id: "w1", billingPlan: "free", billingSubscriptionId: null }, 1)).toBe(
    "Offer already redeemed.",
  );
  expect(
    ineligibleReason({ id: "w1", billingPlan: "free", billingSubscriptionId: null }, 0),
  ).toBeNull();
});
