import { randomUUID, createHash } from "node:crypto";
import type { PromoCode, Prisma } from "@prisma/client";
import Stripe from "stripe";
import { prisma } from "../../lib/prisma.ts";
import { checkoutExpiry, getOffer, normalizeCode, OfferError } from "./offers.ts";
import { getStripeOrThrow } from "./stripe.ts";
import {
  firstPayment,
  locked,
  pair,
  reconcileSession,
  release,
  verifySession,
} from "./settlement.ts";

export { OfferError };
type Quote = Awaited<ReturnType<typeof getOffer>>;
type Actor = { userId: string; workspaceId: string };
type Action =
  | { action: "check" }
  | { action: "preview"; code: string }
  | { action: "continue"; review: string }
  | { action: "release"; attempt: string }
  | { action: "resume"; attempt: string };
const busy = () => new OfferError("Checkout pending. Resume it or try again later.");

const PLAN_NAMES: Record<string, string> = {
  starter: "Starter",
  pro: "Pro",
  enterprise: "Enterprise",
};

export function ineligibleReason(
  workspace: { id: string; billingPlan: string; billingSubscriptionId: string | null } | null,
  redeemedCount: number,
): string | null {
  if (!workspace || workspace.id === process.env.DEMO_WORKSPACE_ID?.trim())
    return "Admin role required.";
  if (workspace.billingPlan !== "free") {
    const planName = PLAN_NAMES[workspace.billingPlan] ?? workspace.billingPlan;
    return `Already on ${planName} plan.`;
  }
  if (workspace.billingSubscriptionId) return "Subscription already active.";
  if (redeemedCount > 0) return "Offer already redeemed.";
  return null;
}

async function eligible(db: Prisma.TransactionClient, { userId, workspaceId }: Actor) {
  const workspace = await db.workspace.findFirst({
    where: { id: workspaceId, members: { some: { userId, role: "ADMIN" } } },
  });
  const redeemedCount =
    workspace && workspace.billingPlan === "free" && !workspace.billingSubscriptionId
      ? await db.promoCode.count({ where: { redeemedByWorkspaceId: workspaceId } })
      : 0;
  const reason = ineligibleReason(workspace, redeemedCount);
  if (reason) throw new OfferError(reason);
  return workspace!.billingCustomerId;
}

function available(row: PromoCode) {
  if (row.status !== "active" || row.revokeRequested || row.expiresAt.getTime() <= Date.now())
    throw new OfferError();
}

function reviewId(row: PromoCode, actor: Actor, quote: Quote) {
  // Bind the displayed terms to this high-entropy row and workspace. The
  // client cannot pick prices, coupon IDs or a different workspace at handoff.
  const token = createHash("sha256")
    .update(JSON.stringify([actor.userId, actor.workspaceId, row.id, quote]))
    .digest("hex");
  return row.id + "." + token;
}

export function matchesQuote(
  session: Stripe.Checkout.Session,
  coupon: string,
  { terms, priceId, meters }: Quote,
) {
  const discounts = session.total_details?.breakdown?.discounts;
  const items = session.line_items;
  if (
    !items ||
    items.has_more ||
    items.data.length !== meters.length + 1 ||
    !meters.every((id) => items.data.some((item) => item.price?.id === id))
  )
    return false;
  const line = session.line_items?.data.find((item) => item.price?.id === priceId);
  return (
    session.status === "open" &&
    session.currency === "usd" &&
    session.payment_method_collection === "always" &&
    !session.allow_promotion_codes &&
    session.amount_total === terms.due &&
    session.total_details?.amount_discount === terms.regular - terms.due &&
    discounts?.length === 1 &&
    discounts[0].discount.coupon.id === coupon &&
    line?.quantity === 1 &&
    line.amount_subtotal === terms.regular &&
    line.amount_total === terms.due
  );
}

// After the maximum Session lifetime plus clock skew, even a late replay
// using this attempt's original expires_at cannot open a fresh Checkout.
function pastSessionWindow(row: PromoCode) {
  return (
    row.pendingPhase === "creating" &&
    !!row.pendingStartedAt &&
    Date.now() - row.pendingStartedAt.getTime() > 65 * 60 * 1000
  );
}

// Never unlock an ambiguous Stripe write. A lost response can be recovered
// from metadata, even when we cannot safely replay the creation request.
export async function refresh(row: PromoCode, close = false) {
  if (!row.pendingAttemptId) return;
  let id = row.pendingSessionId;
  if (!id && row.pendingCustomerId && row.pendingPhase === "creating") {
    for await (const session of getStripeOrThrow().checkout.sessions.list({
      customer: row.pendingCustomerId,
      limit: 100,
      created: { gte: Math.floor(row.pendingStartedAt!.getTime() / 1000) - 60 },
    })) {
      if (session.metadata?.attemptId !== row.pendingAttemptId) continue;
      verifySession(row, session);
      id = session.id;
      await prisma.promoCode.updateMany({
        where: { id: row.id, pendingAttemptId: row.pendingAttemptId, pendingSessionId: null },
        data: { pendingSessionId: id, pendingPhase: "open" },
      });
      break;
    }
  }
  if (!id && row.pendingCustomerId && pastSessionWindow(row)) {
    // Every page of Sessions was checked above. Also require a clean invoice
    // and subscription history, and compare the attempt again under lock.
    await firstPayment(getStripeOrThrow(), row.pendingCustomerId);
    await locked(row, row.pendingWorkspaceId, async (tx, current) => {
      if (
        current.pendingAttemptId === row.pendingAttemptId &&
        pastSessionWindow(current) &&
        !current.pendingSessionId &&
        !current.pendingSubscriptionId
      )
        await release(tx, current);
    });
    return;
  }
  if (id) await reconcileSession(id, close || row.revokeRequested);
  else if (close || row.revokeRequested || row.pendingPhase === "reserved") {
    await locked(row, row.pendingWorkspaceId, async (tx, current) => {
      if (current.pendingAttemptId !== row.pendingAttemptId) return;
      if (
        current.pendingPhase === "reserved" &&
        (close ||
          current.revokeRequested ||
          Date.now() - current.pendingStartedAt!.getTime() > 120000)
      )
        await release(tx, current);
    });
  }
}

async function reserve(actor: Actor, row: PromoCode, quote: Quote, customer: string | null) {
  return locked(row, actor.workspaceId, async (tx, current) => {
    available(current);
    if ((await eligible(tx, actor)) !== customer) throw busy();
    if (
      await tx.promoCode.count({
        where: {
          OR: [pair(current), { pendingWorkspaceId: actor.workspaceId }],
          pendingAttemptId: { not: null },
        },
      })
    )
      throw busy();
    return tx.promoCode.update({
      where: { id: row.id },
      data: {
        pendingUserId: actor.userId,
        pendingWorkspaceId: actor.workspaceId,
        pendingAttemptId: randomUUID(),
        pendingStartedAt: new Date(),
        pendingTerms: JSON.stringify(quote),
        pendingPhase: "reserved",
        pendingCustomerId: customer,
      },
    });
  });
}

async function checkOwner(
  tx: Prisma.TransactionClient,
  actor: Actor,
  row: PromoCode,
  current: PromoCode,
) {
  if (
    !row.pendingAttemptId ||
    current.pendingAttemptId !== row.pendingAttemptId ||
    current.pendingUserId !== actor.userId ||
    current.pendingWorkspaceId !== actor.workspaceId ||
    current.revokeRequested ||
    (await eligible(tx, actor)) !== current.pendingCustomerId
  )
    throw busy();
}

async function clearOrdinarySessions(customer: string, actor: Actor, row: PromoCode) {
  const stripe = getStripeOrThrow();
  for await (const session of stripe.checkout.sessions.list({ customer, status: "open" })) {
    if (session.mode !== "subscription") continue;
    if (session.metadata?.attemptId === row.pendingAttemptId) continue;
    if (session.metadata?.workspaceId !== actor.workspaceId || session.metadata.promoCodeId)
      throw busy();
    // Listing may outlive the attempt. Authorize this specific Session after
    // seeing its ID, keeping Stripe network calls outside the transaction.
    await locked(row, actor.workspaceId, async (tx, current) => {
      await checkOwner(tx, actor, row, current);
      if (current.pendingCustomerId !== customer || current.pendingSubscriptionId) throw busy();
    });
    const closed = await stripe.checkout.sessions.expire(session.id);
    if (closed.status !== "expired") throw busy();
  }
  await firstPayment(stripe, customer);
}

async function createSession(actor: Actor, row: PromoCode, quote: Quote) {
  const stripe = getStripeOrThrow();
  const attemptId = row.pendingAttemptId!;
  const workspaceId = actor.workspaceId;
  const customer =
    row.pendingCustomerId ??
    (
      await stripe.customers.create(
        { metadata: { workspaceId } },
        { idempotencyKey: "workspace-" + workspaceId },
      )
    ).id;
  if (!row.pendingCustomerId) {
    await locked(row, workspaceId, async (tx, current) => {
      await checkOwner(tx, actor, row, current);
      await tx.workspace.update({
        where: { id: workspaceId, billingCustomerId: null },
        data: { billingCustomerId: customer },
      });
      await tx.promoCode.update({ where: { id: row.id }, data: { pendingCustomerId: customer } });
    });
  }
  await clearOrdinarySessions(customer, actor, row);
  const started = await locked(row, workspaceId, async (tx, current) => {
    await checkOwner(tx, actor, row, current);
    if (current.pendingSessionId) throw busy();
    if (current.pendingPhase === "creating") return current.pendingStartedAt!;
    available(current);
    const now = new Date();
    await tx.promoCode.update({
      where: { id: row.id },
      data: { pendingStartedAt: now, pendingPhase: "creating" },
    });
    return now;
  });
  const expires_at = checkoutExpiry(Math.floor(+started / 1000), Math.ceil(+row.expiresAt / 1000));
  if (expires_at <= Date.now() / 1000) throw busy();
  const metadata = { workspaceId, promoCodeId: row.id, attemptId };
  const base = process.env.BETTER_AUTH_URL?.trim() || "http://localhost:3000";
  const successUrl = new URL(
    `/workspaces/${encodeURIComponent(workspaceId)}/settings/billing?success=true&offer=true`,
    base,
  ).toString();
  const cancelUrl = new URL("/redeem", base).toString();
  const session = await stripe.checkout.sessions.create(
    {
      customer,
      mode: "subscription",
      expires_at,
      payment_method_collection: "always",
      line_items: [
        { price: quote.priceId, quantity: 1 },
        ...quote.meters.map((price) => ({ price })),
      ],
      discounts: [{ coupon: row.stripeCouponId }],
      metadata,
      subscription_data: { metadata },
      success_url: successUrl,
      cancel_url: cancelUrl,
    },
    { idempotencyKey: "offer-" + attemptId },
  );
  await prisma.promoCode.updateMany({
    where: { id: row.id, pendingAttemptId: attemptId, pendingSessionId: null },
    data: { pendingSessionId: session.id, pendingPhase: "open" },
  });
  return session.id;
}

async function handoff(actor: Actor, row: PromoCode, quote: Quote) {
  let id = row.pendingSessionId;
  try {
    id ??= await createSession(actor, row, quote);
    const session = await getStripeOrThrow().checkout.sessions.retrieve(id, {
      expand: ["line_items", "total_details.breakdown"],
    });
    if (
      !matchesQuote(session, row.stripeCouponId, quote) ||
      !session.url ||
      session.expires_at <= Date.now() / 1000
    )
      throw new OfferError();
    // Ordinary checkout may have opened another Session while Stripe was
    // creating ours. Recheck on resume as well, before handing out the URL.
    const customer = await eligible(prisma, actor);
    if (!customer || !row.pendingAttemptId) throw busy();
    verifySession({ ...row, pendingCustomerId: customer }, session);
    await clearOrdinarySessions(customer, actor, row);
    await locked(row, actor.workspaceId, async (tx, current) => {
      await checkOwner(tx, actor, row, current);
      verifySession(current, session);
      if (current.pendingPhase !== "open") throw busy();
    });
    return { url: session.url };
  } catch (error) {
    if (id) await reconcileSession(id, true);
    else
      await locked(row, actor.workspaceId, async (tx, current) => {
        if (
          current.pendingAttemptId === row.pendingAttemptId &&
          (current.pendingPhase === "reserved" ||
            (current.pendingPhase === "creating" &&
              !current.pendingSessionId &&
              error instanceof Stripe.errors.StripeInvalidRequestError))
        )
          await release(tx, current);
      });
    throw error;
  }
}

export async function redeem(actor: Actor, request: Action) {
  const customer = await eligible(prisma, actor);
  const stripe = getStripeOrThrow();
  const where = { pendingWorkspaceId: actor.workspaceId };
  if (request.action === "check" || request.action === "resume" || request.action === "release") {
    const pending = await prisma.promoCode.findUnique({ where });
    if (pending) {
      const owns = pending.pendingUserId === actor.userId;
      if (request.action !== "check" && (!owns || request.attempt !== pending.pendingAttemptId))
        throw busy();
      await refresh(pending, request.action === "release");
      const current = await prisma.promoCode.findUnique({ where });
      if (current) {
        if (
          !owns ||
          current.pendingAttemptId !== pending.pendingAttemptId ||
          current.revokeRequested ||
          current.pendingSubscriptionId
        )
          throw busy();
        if (request.action === "check")
          return {
            attempt: current.pendingAttemptId,
            terms: JSON.parse(current.pendingTerms!).terms,
          };
        if (request.action === "release") throw busy();
        if (customer) await firstPayment(stripe, customer);
        const quote = await getOffer(current.plan, current.stripeCouponId);
        if (JSON.stringify(quote) !== current.pendingTerms) {
          await refresh(current, true);
          throw new OfferError();
        }
        return handoff(actor, current, quote);
      }
    }
    if (request.action === "resume") throw busy();
    await eligible(prisma, actor);
    if (customer) await firstPayment(stripe, customer);
    return { eligible: true };
  }
  const row = await prisma.promoCode.findUnique({
    where:
      request.action === "preview"
        ? { code: normalizeCode(request.code) }
        : { id: request.review.split(".")[0] },
  });
  if (!row) throw new OfferError();
  available(row);
  const pending = await prisma.promoCode.findFirst({
    where: { ...pair(row), pendingAttemptId: { not: null } },
  });
  if (pending && request.action === "continue") await refresh(pending);
  if (pending && request.action === "preview") {
    // A stale reservation may be reconciled on Continue. Preview never writes.
    const abandoned =
      pending.pendingPhase === "reserved" &&
      Date.now() - pending.pendingStartedAt!.getTime() > 120000;
    if (
      !abandoned &&
      !pastSessionWindow(pending) &&
      (!pending.pendingSessionId ||
        (await stripe.checkout.sessions.retrieve(pending.pendingSessionId)).status !== "expired")
    )
      throw busy();
  }
  if (customer) await firstPayment(stripe, customer);
  const quote = await getOffer(row.plan, row.stripeCouponId);
  const review = reviewId(row, actor, quote);
  if (request.action === "preview") return { terms: quote.terms, review };
  if (review !== request.review) throw new OfferError("Offer changed. Review the code again.");
  const reserved = await reserve(actor, row, quote, customer);
  return handoff(actor, reserved, quote);
}
