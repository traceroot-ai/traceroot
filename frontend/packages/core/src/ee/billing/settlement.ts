import type { Prisma, PromoCode } from "@prisma/client";
import type Stripe from "stripe";
import { prisma } from "../../lib/prisma.ts";
import { getStripeOrThrow } from "./stripe.ts";
import { OfferError } from "./offers.ts";
import { isUpgrade, mapPriceIdToPlan, planForSubscription, PlanType } from "./plans.ts";
import { findPlanItem } from "./subscriptionItems.ts";

function unpaid(invoice: Stripe.Invoice, sub: string) {
  return (
    invoice.subscription === sub &&
    invoice.billing_reason === "subscription_create" &&
    invoice.status === "void" &&
    !invoice.paid &&
    invoice.amount_paid === 0
  );
}

export async function firstPayment(stripe: Stripe, customer: string) {
  const ineligible = new OfferError("Choose a workspace with no previous subscription or invoice.");
  const account = await stripe.customers.retrieve(customer);
  if (account.deleted || account.discount || account.balance) throw ineligible;
  const expired = new Map<string, string>();
  for await (const sub of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) {
    if (sub.status === "incomplete") throw new OfferError("Payment pending. Try again later.");
    if (sub.status !== "incomplete_expired" || typeof sub.latest_invoice !== "string")
      throw ineligible;
    expired.set(sub.latest_invoice, sub.id);
  }
  for await (const invoice of stripe.invoices.list({ customer, limit: 1 })) {
    const sub = expired.get(invoice.id);
    if (!sub || !unpaid(invoice, sub)) throw ineligible;
    expired.delete(invoice.id);
  }
  if (expired.size) throw ineligible;
}

export function paymentState(sub: Stripe.Subscription) {
  if (sub.status === "active") return "redeem";
  const invoice = sub.latest_invoice;
  if (
    sub.status === "incomplete_expired" &&
    invoice &&
    typeof invoice !== "string" &&
    unpaid(invoice, sub.id)
  )
    return "release";
  return "hold";
}

export function pair(row: PromoCode) {
  return row.groupId === null ? { id: row.id } : { campaign: row.campaign, groupId: row.groupId };
}

// All writers take the workspace first, then the entire immutable pair in UUID order.
export async function locked<T>(
  row: PromoCode,
  workspace: string | null,
  fn: (tx: Prisma.TransactionClient, current: PromoCode) => Promise<T>,
) {
  return prisma.$transaction(async (tx) => {
    if (workspace) await tx.$queryRaw`SELECT id FROM workspaces WHERE id=${workspace} FOR UPDATE`;
    if (row.groupId === null)
      await tx.$queryRaw`SELECT id FROM promo_codes WHERE id=${row.id}::uuid FOR UPDATE`;
    else
      await tx.$queryRaw`SELECT id FROM promo_codes WHERE campaign=${row.campaign} AND "groupId"=${row.groupId} ORDER BY id FOR UPDATE`;
    return fn(tx, await tx.promoCode.findUniqueOrThrow({ where: { id: row.id } }));
  });
}

const cleared = {
  pendingAttemptId: null,
  pendingUserId: null,
  pendingWorkspaceId: null,
  pendingStartedAt: null,
  pendingTerms: null,
  pendingCustomerId: null,
  pendingPhase: null,
  pendingSessionId: null,
  pendingSubscriptionId: null,
};

export function release(tx: Prisma.TransactionClient, row: PromoCode) {
  return tx.promoCode.update({
    where: { id: row.id },
    data: { ...cleared, status: row.revokeRequested ? "revoked" : "active" },
  });
}

export function verifySession(row: PromoCode, session: Stripe.Checkout.Session) {
  if (
    !row.pendingAttemptId ||
    session.metadata?.promoCodeId !== row.id ||
    session.metadata.attemptId !== row.pendingAttemptId ||
    session.metadata.workspaceId !== row.pendingWorkspaceId ||
    session.customer !== row.pendingCustomerId ||
    (row.pendingSessionId && session.id !== row.pendingSessionId)
  )
    throw new Error("Checkout mismatch");
}

export async function reconcileSubscription(id: string) {
  const stripe = getStripeOrThrow();
  const sub = await stripe.subscriptions.retrieve(id, { expand: ["latest_invoice"] });
  const { promoCodeId, workspaceId, attemptId } = sub.metadata;
  if (!workspaceId || !promoCodeId || !attemptId) throw new Error("Missing redemption reference");
  const row = await prisma.promoCode.findUniqueOrThrow({ where: { id: promoCodeId } });
  const priceId = findPlanItem(sub.items.data)?.price.id ?? null;
  const plan = mapPriceIdToPlan(priceId);
  const billing = {
    billingSubscriptionId: id,
    billingPlan: plan,
    billingStatus: sub.status,
    billingPriceId: priceId,
    billingPeriodStart: new Date(sub.current_period_start * 1000),
    billingPeriodEnd: new Date(sub.current_period_end * 1000),
  };
  if (row.subscriptionId === id && row.redeemedByWorkspaceId === workspaceId) {
    // Keep plan changes, unpaid/dunning transitions, and cancellations serialized per workspace
    // without re-consuming the code.
    await prisma.$transaction(async (tx) => {
      const [workspace] = await tx.$queryRaw<{ plan: PlanType }[]>`
        SELECT billing_plan AS plan FROM workspaces
        WHERE id = ${workspaceId}
          AND billing_subscription_id = ${id}
          AND billing_customer_id = ${sub.customer as string}
        FOR NO KEY UPDATE
      `;
      if (!workspace) return;
      const latest = await stripe.subscriptions.retrieve(id);
      const latestPriceId = findPlanItem(latest.items.data)?.price.id ?? null;
      const latestPlan = planForSubscription(latestPriceId, latest.status);
      const isUnpaidUpgrade = latest.status === "past_due" && isUpgrade(workspace.plan, latestPlan);
      await tx.workspace.update({
        where: { id: workspaceId },
        data:
          latest.status === "canceled"
            ? {
                billingSubscriptionId: null,
                billingStatus: null,
                billingPriceId: null,
                billingPlan: PlanType.FREE,
                billingPeriodStart: null,
                billingPeriodEnd: null,
              }
            : {
                billingSubscriptionId: id,
                ...(isUnpaidUpgrade ? {} : { billingPlan: latestPlan }),
                billingStatus: latest.status,
                billingPriceId: latestPriceId,
                billingPeriodStart: new Date(latest.current_period_start * 1000),
                billingPeriodEnd: new Date(latest.current_period_end * 1000),
              },
      });
    });
    return;
  }
  if (row.pendingAttemptId !== attemptId) {
    if (sub.status === "incomplete_expired") return;
    throw new Error("Unexpected subscription");
  }
  if (!row.pendingSessionId) throw new Error("Session creation still pending");
  const session = await stripe.checkout.sessions.retrieve(row.pendingSessionId);
  verifySession(row, session);
  if (
    session.subscription !== id ||
    session.status !== "complete" ||
    sub.customer !== row.pendingCustomerId ||
    workspaceId !== row.pendingWorkspaceId ||
    plan !== row.plan ||
    (sub.status === "active" &&
      (sub.discount?.coupon.id !== row.stripeCouponId || sub.discounts?.length > 1))
  )
    throw new Error("Subscription mismatch");
  await locked(row, workspaceId, async (tx, current) => {
    if (current.pendingAttemptId !== attemptId) return;
    switch (paymentState(sub)) {
      case "hold":
        if (sub.status !== "incomplete") throw new Error("Payment requires investigation");
        await tx.promoCode.update({
          where: { id: current.id },
          data: { pendingPhase: "settling", pendingSubscriptionId: id },
        });
        return;
      case "release":
        await release(tx, current);
        return;
      case "redeem":
        await tx.workspace.update({
          where: {
            id: workspaceId,
            billingCustomerId: current.pendingCustomerId,
            billingSubscriptionId: null,
            billingPlan: "free",
          },
          data: billing,
        });
        await tx.promoCode.update({
          where: { id: current.id },
          data: {
            ...cleared,
            status: "redeemed",
            redeemedAt: new Date(),
            redeemedByUserId: current.pendingUserId,
            redeemedByWorkspaceId: workspaceId,
            subscriptionId: id,
          },
        });
        await tx.promoCode.updateMany({
          where: { ...pair(current), status: "active" },
          data: { status: "invalidated" },
        });
    }
  });
}

// Webhook and lazy recovery share the same terminal-state checks. Never
// release a reservation on a timeout, a cancel redirect or an unverified event.
export async function reconcileSession(sessionId: string, close = false) {
  const stripe = getStripeOrThrow();
  const row = await prisma.promoCode.findUnique({ where: { pendingSessionId: sessionId } });
  if (!row) return;
  let session = await stripe.checkout.sessions.retrieve(sessionId);
  verifySession(row, session);
  if (close && session.status === "open") {
    session = await stripe.checkout.sessions.expire(sessionId);
    verifySession(row, session);
  }
  if (session.status === "complete" && typeof session.subscription === "string")
    return reconcileSubscription(session.subscription);
  if (session.status === "expired" && !session.subscription) {
    await locked(row, row.pendingWorkspaceId, async (tx, current) => {
      if (current.pendingAttemptId === row.pendingAttemptId && !current.pendingSubscriptionId)
        await release(tx, current);
    });
  }
}
