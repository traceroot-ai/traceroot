import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
import { prisma } from "../../../lib/prisma.ts";
import { redeem } from "../redeem.ts";

const { stripe, terms } = vi.hoisted(() => ({
  stripe: {
    customers: { create: vi.fn(), retrieve: async () => ({}) },
    checkout: { sessions: { list: vi.fn(), create: vi.fn(), retrieve: vi.fn(), expire: vi.fn() } },
    subscriptions: { list: () => [] },
    invoices: { list: () => [] },
  },
  terms: { plan: "starter", months: 2, due: 0, regular: 3000, percent: 100 },
}));
vi.mock("../stripe.ts", () => ({ getStripeOrThrow: () => stripe }));
vi.mock("../offers.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../offers.ts")>()),
  getOffer: async (plan: string) => ({
    terms: { ...terms, plan },
    priceId: "plan",
    meters: ["a", "b", "c"],
  }),
}));
vi.mock("../../../lib/prisma.ts", async () => {
  const { PrismaClient } = await import("@prisma/client");
  return { prisma: new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "checkout reservation with PostgreSQL and a fake Stripe client",
  () => {
    const campaign = randomUUID();
    const actor = { userId: randomUUID(), workspaceId: randomUUID() };
    const other = { ...actor, workspaceId: randomUUID() };
    const codes = [randomUUID().toUpperCase(), randomUUID().toUpperCase()];
    const pending = () =>
      prisma.promoCode.findFirst({ where: { campaign, pendingAttemptId: { not: null } } });
    const sessions = stripe.checkout.sessions;
    beforeAll(async () => {
      await prisma.user.create({
        data: { id: actor.userId, email: actor.userId + "@example.test" },
      });
      for (const { workspaceId, userId } of [actor, other]) {
        await prisma.workspace.create({
          data: {
            id: workspaceId,
            name: "example",
            members: { create: { id: randomUUID(), userId, role: "ADMIN" } },
          },
        });
      }
      await prisma.promoCode.createMany({
        data: codes.map((code, i) => ({
          code,
          campaign,
          groupId: "pair",
          slot: "1",
          plan: i ? "pro" : "starter",
          expiresAt: new Date(Date.now() + 600000),
          stripeCouponId: "coupon",
        })),
      });
      stripe.customers.create.mockImplementation(async () => ({ id: randomUUID() }));
      sessions.list.mockReturnValue([]);
      sessions.create.mockImplementation(async ({ customer, metadata, expires_at }) => {
        const session = {
          id: randomUUID(),
          metadata,
          customer,
          expires_at,
          url: "https://checkout.example.test/",
          status: "open",
          currency: "usd",
          amount_total: 0,
          payment_method_collection: "always",
          total_details: {
            amount_discount: 3000,
            breakdown: { discounts: [{ discount: { coupon: { id: "coupon" } } }] },
          },
          line_items: {
            data: [
              { price: { id: "plan" }, quantity: 1, amount_subtotal: 3000, amount_total: 0 },
              ...["a", "b", "c"].map((id) => ({ price: { id } })),
            ],
          },
        };
        sessions.retrieve.mockResolvedValue(session);
        sessions.expire.mockResolvedValue({ ...session, status: "expired" });
        return session;
      });
    });
    afterAll(async () => {
      await prisma.promoCode.deleteMany({ where: { campaign } });
      await prisma.workspace.deleteMany({
        where: { id: { in: [actor.workspaceId, other.workspaceId] } },
      });
      await prisma.user.delete({ where: { id: actor.userId } });
      await prisma.$disconnect();
    });

    it("compares both offers freely and allows only one concurrent handoff across workspaces", async () => {
      await expect(redeem({ ...actor, userId: "other" }, { action: "check" })).rejects.toThrow();
      await expect(redeem(actor, { action: "check" })).resolves.toEqual({ eligible: true });
      const previews = await Promise.all(
        [actor, other].map((user, i) => redeem(user, { action: "preview", code: codes[i] })),
      );
      await redeem(actor, { action: "preview", code: codes[1] });
      expect(await pending()).toBeNull();
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(sessions.create).not.toHaveBeenCalled();

      const reviews = previews.map((p) => {
        if (!("review" in p) || !p.review) throw new Error();
        return p.review;
      });
      await expect(redeem(other, { action: "continue", review: reviews[0] })).rejects.toThrow();
      const outcomes = await Promise.allSettled(
        [actor, other].map((user, i) => redeem(user, { action: "continue", review: reviews[i] })),
      );
      expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      expect(sessions.create).toHaveBeenCalledTimes(1);
      const params = sessions.create.mock.calls[0][0];
      expect(params.discounts).toEqual([{ coupon: "coupon" }]);
      expect(params.line_items).toHaveLength(4);
      expect(params.allow_promotion_codes).toBeUndefined();
      expect(params.payment_method_collection).toBe("always");
      expect(params.expires_at).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 1798);
      expect(codes.some((code) => JSON.stringify(params).includes(code))).toBe(false);
      const row = await pending();
      const owner = row!.pendingWorkspaceId === actor.workspaceId ? actor : other;
      const attempt = row!.pendingAttemptId!;
      await expect(redeem(owner, { action: "check" })).resolves.toMatchObject({ attempt });
      await expect(redeem(owner, { action: "preview", code: codes[0] })).rejects.toThrow();
      await expect(redeem(owner, { action: "resume", attempt })).resolves.toHaveProperty("url");
      expect(sessions.create).toHaveBeenCalledTimes(1);
      await redeem(owner, { action: "release", attempt });
      expect(sessions.expire).toHaveBeenCalledWith(row!.pendingSessionId);
      expect(await pending()).toBeNull();
    });

    it("expires ordinary checkout opened while the discounted Session was being created", async () => {
      const preview = await redeem(actor, { action: "preview", code: codes[0] });
      if (!("review" in preview) || !preview.review) throw new Error();
      sessions.list
        .mockReturnValueOnce([])
        .mockReturnValueOnce([
          { id: "ordinary", mode: "subscription", metadata: { workspaceId: actor.workspaceId } },
        ]);
      await expect(
        redeem(actor, { action: "continue", review: preview.review }),
      ).resolves.toHaveProperty("url");
      const row = await pending();
      await redeem(actor, { action: "release", attempt: row!.pendingAttemptId! });
      expect(sessions.expire).toHaveBeenCalledWith("ordinary");
    });

    it("leaves ordinary checkout alone when release overtakes resume during listing", async () => {
      const preview = await redeem(actor, { action: "preview", code: codes[0] });
      if (!("review" in preview) || !preview.review) throw new Error();
      await redeem(actor, { action: "continue", review: preview.review });
      const attempt = (await pending())!.pendingAttemptId!;
      sessions.list.mockReturnValueOnce(
        (async function* () {
          await redeem(actor, { action: "release", attempt });
          yield { id: "later", mode: "subscription", metadata: { workspaceId: actor.workspaceId } };
        })(),
      );
      await expect(redeem(actor, { action: "resume", attempt })).rejects.toThrow();
      expect(await pending()).toBeNull();
      expect(sessions.expire).not.toHaveBeenCalledWith("later");
    });

    it("holds a lost write until the Session window closes and Stripe history is clean", async () => {
      const preview = await redeem(actor, { action: "preview", code: codes[0] });
      if (!("review" in preview) || !preview.review) throw new Error();
      sessions.create.mockRejectedValueOnce(new Error("unknown"));
      await expect(redeem(actor, { action: "continue", review: preview.review })).rejects.toThrow();
      expect(await redeem(actor, { action: "check" })).toHaveProperty("attempt");
      const row = await pending();
      await prisma.promoCode.update({
        where: { id: row!.id },
        data: { pendingStartedAt: new Date(Date.now() - 66 * 60 * 1000) },
      });
      expect(await redeem(actor, { action: "check" })).toEqual({ eligible: true });
      expect(await pending()).toBeNull();
    });
    it("recovers a lost create response by metadata and clears on verified expiry", async () => {
      const preview = await redeem(actor, { action: "preview", code: codes[0] });
      if (!("review" in preview) || !preview.review) throw new Error();
      sessions.create.mockRejectedValueOnce(new Error("connection lost"));
      await expect(redeem(actor, { action: "continue", review: preview.review })).rejects.toThrow();
      const row = await pending();
      expect(row?.pendingPhase).toBe("creating");
      const { metadata, customer } = sessions.create.mock.calls.at(-1)![0];
      const expired = {
        id: randomUUID(),
        metadata,
        customer,
        status: "expired",
        subscription: null,
      };
      sessions.list.mockReturnValueOnce([expired]);
      sessions.retrieve.mockResolvedValueOnce(expired);
      expect(await redeem(actor, { action: "check" })).toEqual({ eligible: true });
      expect(await pending()).toBeNull();
    });
  },
);
