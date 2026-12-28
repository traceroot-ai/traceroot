import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { prisma } from "../../../lib/prisma.ts";
import { reconcileSession, reconcileSubscription } from "../settlement.ts";

const stripe = vi.hoisted(() => {
  vi.stubEnv("STRIPE_PRICE_ID_STARTER", "price");
  return {
    subscriptions: { retrieve: vi.fn() },
    checkout: { sessions: { retrieve: vi.fn(), expire: vi.fn() } },
  };
});
vi.mock("../stripe.ts", () => ({ getStripeOrThrow: () => stripe }));
vi.mock("../../../lib/prisma.ts", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { prisma: new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

// Integration tests use real row locks and transactions, with Stripe responses
// supplied locally. Signed delivery is a separate end-to-end check.
describe.skipIf(!process.env.TEST_DATABASE_URL)("settlement on PostgreSQL", () => {
  const campaign = randomUUID();
  const workspaceId = randomUUID();
  const customer = randomUUID();
  const sessionId = randomUUID();
  const id = randomUUID();
  const metadata = { workspaceId, promoCodeId: randomUUID(), attemptId: randomUUID() };
  const session = { id: sessionId, customer, metadata, status: "complete", subscription: id };
  const sub = {
    id,
    metadata,
    customer,
    items: { data: [{ price: { id: "price" } }] },
    discount: { coupon: { id: "coupon" } },
    discounts: ["coupon"],
    current_period_start: 1000,
    current_period_end: 2000,
  };
  const clear = async () => {
    await prisma.promoCode.deleteMany({ where: { campaign } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  };
  const rows = () => prisma.promoCode.findMany({ where: { campaign }, orderBy: { plan: "desc" } });
  const workspace = () => prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  beforeEach(async () => {
    await clear();
    await prisma.workspace.create({
      data: { id: workspaceId, name: "test", billingCustomerId: customer },
    });
    const common = {
      campaign,
      slot: "1",
      groupId: "1",
      stripeCouponId: "coupon",
      expiresAt: new Date(Date.now() + 3600000),
    };
    await prisma.promoCode.createMany({
      data: [
        {
          ...common,
          id: metadata.promoCodeId,
          plan: "starter",
          code: randomUUID(),
          pendingAttemptId: metadata.attemptId,
          pendingWorkspaceId: workspaceId,
          pendingCustomerId: customer,
          pendingUserId: "admin",
          pendingSessionId: sessionId,
        },
        { ...common, code: randomUUID(), plan: "pro" },
      ],
    });
    stripe.checkout.sessions.retrieve.mockResolvedValue(session);
  });
  afterAll(async () => {
    await clear();
    await prisma.$disconnect();
  });
  it("holds incomplete, settles activation once under concurrent delivery and never restores after cancellation", async () => {
    stripe.subscriptions.retrieve.mockResolvedValue({ ...sub, status: "incomplete" });
    await reconcileSession(sessionId);
    expect((await workspace()).billingPlan).toBe("free");
    expect((await rows())[0]).toMatchObject({ status: "active", pendingSubscriptionId: id });
    stripe.subscriptions.retrieve.mockResolvedValue({ ...sub, status: "active" });
    await Promise.all([reconcileSession(sessionId), reconcileSubscription(id)]);
    const [winner, other] = await rows();
    expect(winner).toMatchObject({
      status: "redeemed",
      pendingAttemptId: null,
      redeemedByUserId: "admin",
      subscriptionId: id,
    });
    expect(other.status).toBe("invalidated");
    expect((await workspace()).billingPlan).toBe("starter");
    await reconcileSubscription(id);
    stripe.subscriptions.retrieve.mockResolvedValue({ ...sub, status: "unpaid" });
    await reconcileSubscription(id);
    expect((await workspace()).billingPlan).toBe("free");
    stripe.subscriptions.retrieve.mockResolvedValue({ ...sub, status: "canceled" });
    await reconcileSubscription(id);
    expect((await workspace()).billingPlan).toBe("free");
    expect((await workspace()).billingSubscriptionId).toBeNull();
    expect((await rows())[0].redeemedAt).toEqual(winner.redeemedAt);
  });
  it("releases verified unpaid expiry and ignores replay", async () => {
    stripe.subscriptions.retrieve.mockResolvedValue({
      ...sub,
      status: "incomplete_expired",
      latest_invoice: {
        status: "void",
        amount_paid: 0,
        paid: false,
        subscription: id,
        billing_reason: "subscription_create",
      },
    });
    await reconcileSubscription(id);
    await reconcileSubscription(id);
    expect((await rows())[0]).toMatchObject({ status: "active", pendingAttemptId: null });
  });
  it("keeps a mismatched session locked and only releases after confirmed expiration", async () => {
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...session, customer: "other" });
    await expect(reconcileSession(sessionId)).rejects.toThrow();
    expect((await rows())[0].pendingAttemptId).toBe(metadata.attemptId);
    stripe.checkout.sessions.retrieve.mockResolvedValue({
      ...session,
      status: "open",
      subscription: null,
    });
    stripe.checkout.sessions.expire.mockResolvedValue({
      ...session,
      status: "expired",
      subscription: null,
    });
    await reconcileSession(sessionId, true);
    expect((await rows())[0].pendingAttemptId).toBeNull();
  });
});
