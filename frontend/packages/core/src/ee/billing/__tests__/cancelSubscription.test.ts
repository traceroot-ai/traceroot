import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { stopSubscriptionRenewal } from "../cancelSubscription.ts";

const retrieve = vi.fn();
const update = vi.fn();
const cancel = vi.fn();
const release = vi.fn();
const stripe = {
  subscriptions: { retrieve, update, cancel },
  subscriptionSchedules: { release },
} as unknown as Stripe;

const bounded = { timeout: 3_000, maxNetworkRetries: 0 };
const subscription = (overrides: Record<string, unknown> = {}) => ({
  id: "sub_1",
  status: "active",
  cancel_at_period_end: false,
  schedule: null,
  ...overrides,
});

beforeEach(() => {
  for (const fn of [retrieve, update, cancel, release]) fn.mockReset().mockResolvedValue({});
});

describe("stopSubscriptionRenewal", () => {
  it.each(["active", "trialing", "past_due", "unpaid", "paused"])(
    "cancels a subscription that is %s at the end of its period",
    async (status) => {
      retrieve.mockResolvedValue(subscription({ status }));
      await stopSubscriptionRenewal(stripe, "sub_1");
      expect(retrieve).toHaveBeenCalledWith("sub_1", {}, bounded);
      expect(update).toHaveBeenCalledExactlyOnceWith(
        "sub_1",
        { cancel_at_period_end: true },
        bounded,
      );
      expect(cancel).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    },
  );

  it.each([["sched_1"], [{ id: "sched_1" }]])(
    "releases a pending plan change before canceling (%j)",
    async (schedule) => {
      retrieve.mockResolvedValue(subscription({ schedule }));
      await stopSubscriptionRenewal(stripe, "sub_1");
      expect(release).toHaveBeenCalledExactlyOnceWith("sched_1", {}, bounded);
      expect(update).toHaveBeenCalledTimes(1);
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
    },
  );

  it("cancels an incomplete subscription right away: nothing was paid", async () => {
    retrieve.mockResolvedValue(subscription({ status: "incomplete" }));
    await stopSubscriptionRenewal(stripe, "sub_1");
    expect(cancel).toHaveBeenCalledExactlyOnceWith("sub_1", {}, bounded);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    { status: "canceled" },
    { status: "incomplete_expired" },
    { cancel_at_period_end: true },
  ])("changes nothing when it will not renew anyway (%j)", async (overrides) => {
    retrieve.mockResolvedValue(subscription(overrides));
    await stopSubscriptionRenewal(stripe, "sub_1");
    expect(update).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("treats a subscription Stripe does not know as already stopped", async () => {
    retrieve.mockRejectedValue(Object.assign(new Error("No such"), { code: "resource_missing" }));
    await expect(stopSubscriptionRenewal(stripe, "sub_1")).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ["the read", retrieve, {}],
    ["the cancel at period end", update, {}],
    ["the immediate cancel", cancel, { status: "incomplete" }],
    ["the release of a pending plan change", release, { schedule: "sched_1" }],
  ])("throws any other Stripe failure, from %s", async (_call, failing, overrides) => {
    retrieve.mockResolvedValue(subscription(overrides));
    failing.mockRejectedValue(new Error("rate limited"));
    await expect(stopSubscriptionRenewal(stripe, "sub_1")).rejects.toThrow("rate limited");
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("does not cancel when the pending plan change could not be released", async () => {
    retrieve.mockResolvedValue(subscription({ schedule: "sched_1" }));
    release.mockRejectedValue(new Error("rate limited"));
    await expect(stopSubscriptionRenewal(stripe, "sub_1")).rejects.toThrow("rate limited");
    expect(update).not.toHaveBeenCalled();
  });
});
