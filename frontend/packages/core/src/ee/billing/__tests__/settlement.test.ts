import { it, expect } from "vitest";
import { paymentState, firstPayment } from "../settlement.ts";
import type Stripe from "stripe";

const expired = { id: "old", status: "incomplete_expired", latest_invoice: "void" };
const invoice = {
  id: "void",
  subscription: "old",
  status: "void",
  paid: false,
  amount_paid: 0,
  billing_reason: "subscription_create",
};
function history(subs = [expired], invoices = [invoice]) {
  return firstPayment(
    {
      subscriptions: { list: () => subs },
      invoices: { list: () => invoices },
      customers: { retrieve: () => ({}) },
    } as unknown as Stripe,
    "customer",
  );
}
it("checks beyond an exempt void invoice", async () => {
  await expect(history()).resolves.toBeUndefined();
  await expect(history([expired], [invoice, { ...invoice, status: "paid" }])).rejects.toThrow();
  await expect(history([expired], [{ ...invoice, amount_paid: 1 }])).rejects.toThrow();
  for (const status of ["active", "trialing", "canceled", "incomplete", "paused"])
    await expect(history([{ ...expired, status }])).rejects.toThrow();
});
it("keeps unverified payments pending, including ambiguous expiry", () => {
  const state = (status: string, latest_invoice: unknown = invoice) =>
    paymentState({ status, id: "old", latest_invoice } as Stripe.Subscription);
  expect(state("active")).toBe("redeem");
  expect(state("incomplete")).toBe("hold");
  expect(state("incomplete_expired")).toBe("release");
  expect(state("incomplete_expired", { ...invoice, paid: true })).toBe("hold");
  expect(state("incomplete_expired", "unexpanded")).toBe("hold");
});
