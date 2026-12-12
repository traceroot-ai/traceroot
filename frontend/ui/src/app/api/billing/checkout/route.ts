import { randomUUID } from "crypto";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { getRequestSession } from "@/lib/request-session";
import {
  prisma,
  getStripeOrThrow,
  getPlanConfig,
  PlanType,
  METERED_PRICE_ENV_VARS,
} from "@traceroot/core";

// A claim is a random pending value first because the Stripe session id does not
// exist until after the API call. The timestamp lets a later request recover
// when the process died between creating the session and storing its id; five
// minutes is far longer than that write should ever take.
const PENDING_CHECKOUT_PREFIX = "pending:";
const PENDING_CHECKOUT_TIMEOUT_MS = 5 * 60 * 1000;
// Stripe requires checkout sessions to live at least 30 minutes. The extra
// minute covers the time spent validating and submitting the create request.
const CHECKOUT_SESSION_TTL_SECONDS = 31 * 60;
// These cannot resume billing. Every other status is treated as live: unpaid,
// incomplete and paused subscriptions can all become active again.
const TERMINAL_SUBSCRIPTION_STATUSES = new Set(["canceled", "incomplete_expired"]);

type CheckoutSessionState = {
  id: string;
  status: string | null;
  url: string | null;
  metadata?: Record<string, string> | null;
  subscription?: string | { id: string } | null;
};

function isPendingCheckout(lockId: string): boolean {
  return lockId.startsWith(PENDING_CHECKOUT_PREFIX);
}

function isStalePendingCheckout(createdAt: Date | null | undefined): boolean {
  // A pending claim is always written with a timestamp. A missing one cannot be
  // a claim that just started, so treating it as stale is the recovering path.
  return !createdAt || Date.now() - createdAt.getTime() > PENDING_CHECKOUT_TIMEOUT_MS;
}

function checkoutSubscriptionId(session: CheckoutSessionState): string | null {
  const subscription = session.subscription;
  if (!subscription) return null;
  return typeof subscription === "string" ? subscription : subscription.id;
}

function isStripeNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  );
}

async function handlePOST(req: NextRequest) {
  try {
    const session = await getRequestSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { workspaceId, plan } = await req.json();

    // Validate plan (free plan has no checkout - users just sign up)
    const paidPlans: PlanType[] = [PlanType.STARTER, PlanType.PRO, PlanType.ENTERPRISE];
    if (!plan || !paidPlans.includes(plan)) {
      return NextResponse.json({ error: "Invalid plan" }, { status: 400 });
    }

    const planConfig = getPlanConfig(plan as PlanType);
    if (!planConfig.billingPriceId) {
      return NextResponse.json({ error: "Plan not configured" }, { status: 400 });
    }

    // Get workspace and verify access
    const workspace = await prisma.workspace.findFirst({
      where: {
        id: workspaceId,
        members: { some: { userId: session.user.id, role: "ADMIN" } },
      },
    });
    if (!workspace) {
      return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
    }

    const stripe = getStripeOrThrow();
    const lockAtStart = workspace.billingCheckoutSessionId ?? null;

    // Resolve the existing claim before creating anything. Only one session may
    // be payable at a time: an open session for the same plan is reused, one for
    // another plan is expired before replacement, and a completed session keeps
    // blocking checkout until its subscription can no longer bill. The last rule
    // is deliberately local to the session rather than a general subscription
    // guard: even without one, the session this workspace just completed must not
    // be forgotten merely because its webhook has not been processed yet.
    if (lockAtStart && isPendingCheckout(lockAtStart)) {
      if (!isStalePendingCheckout(workspace.billingCheckoutSessionCreatedAt)) {
        return NextResponse.json(
          { error: "Checkout is already being prepared. Try again in a moment." },
          { status: 409 },
        );
      }
    } else if (lockAtStart) {
      let existingSession: CheckoutSessionState | null = null;
      try {
        existingSession = (await stripe.checkout.sessions.retrieve(
          lockAtStart,
        )) as CheckoutSessionState;
      } catch (error) {
        if (!isStripeNotFound(error)) throw error;
      }

      if (existingSession?.status === "open") {
        if (existingSession.url && existingSession.metadata?.plan === plan) {
          return NextResponse.json({ url: existingSession.url });
        }
        // A different plan was chosen. Expire the old session before replacing
        // it; if expiry fails this request must fail rather than leave two
        // payable checkout URLs in circulation. The one expected failure is the
        // user paying the old session in this instant: Stripe refuses to expire
        // a completed session, and that paid session must win.
        try {
          await stripe.checkout.sessions.expire(existingSession.id);
        } catch (expireError) {
          const reread = (await stripe.checkout.sessions.retrieve(
            existingSession.id,
          )) as CheckoutSessionState;
          if (reread.status === "complete") {
            return NextResponse.json(
              { error: "Checkout has already completed for this workspace" },
              { status: 409 },
            );
          }
          if (reread.status !== "expired") throw expireError;
        }
      } else if (existingSession?.status === "complete") {
        const subscriptionId = checkoutSubscriptionId(existingSession);
        let subscriptionIsTerminal = false;
        if (subscriptionId) {
          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          subscriptionIsTerminal = TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status);
        }
        if (!subscriptionIsTerminal) {
          return NextResponse.json(
            { error: "Checkout has already completed for this workspace" },
            { status: 409 },
          );
        }
      } else if (existingSession && existingSession.status !== "expired") {
        // Unknown future states are safer as conflicts than as reusable sessions.
        return NextResponse.json({ error: "Checkout is already in progress" }, { status: 409 });
      }
    }

    // Claim the workspace atomically. The `where` still names the exact lock seen
    // above, so a concurrent request that won the race changed it and makes this
    // update match zero rows. No checkout session is created by the loser.
    const pendingLockId = `${PENDING_CHECKOUT_PREFIX}${randomUUID()}`;
    const claimedAt = new Date();
    const claim = await prisma.workspace.updateMany({
      where: { id: workspaceId, billingCheckoutSessionId: lockAtStart },
      data: {
        billingCheckoutSessionId: pendingLockId,
        billingCheckoutSessionCreatedAt: claimedAt,
      },
    });
    if (claim.count !== 1) {
      return NextResponse.json(
        { error: "Checkout is already being prepared. Try again in a moment." },
        { status: 409 },
      );
    }

    let createdSession: CheckoutSessionState | null = null;
    let lockFinalized = false;
    try {
      // Create or get Stripe customer. The checkout claim above serializes this
      // path, so two concurrent first upgrades cannot create two customers.
      let customerId = workspace.billingCustomerId;
      if (!customerId) {
        const customer = await stripe.customers.create({
          email: session.user.email ?? undefined,
          metadata: { workspaceId },
        });
        customerId = customer.id;
        await prisma.workspace.update({
          where: { id: workspaceId },
          data: { billingCustomerId: customerId },
        });
      }

      // Create checkout session with plan price + all three metered products.
      // Metered items have no quantity — usage flows from Stripe meter events.
      // All three are required so paid plans can be billed for chat, RCA, and
      // detector hosted-LLM usage. Missing any one means that meter's events
      // will fire successfully but no charge will appear on the customer's bill.
      const lineItems: { price: string; quantity?: number }[] = [
        { price: planConfig.billingPriceId, quantity: 1 },
      ];
      // The same list findPlanItem excludes, so a meter added there is also added here.
      for (const envName of METERED_PRICE_ENV_VARS) {
        const priceId = process.env[envName];
        if (priceId) {
          lineItems.push({ price: priceId });
        } else {
          // Loud warning so prod misconfig surfaces in logs instead of silently
          // dropping a metered line item (which means meter events fire but no
          // revenue accrues for that usage type).
          console.warn(
            `[Billing] ${envName} is not set — checkout will skip this metered price. ` +
              `Meter events for this usage type will fire but no charge will appear on the bill.`,
          );
        }
      }

      const checkoutSession = (await stripe.checkout.sessions.create({
        customer: customerId,
        mode: "subscription",
        line_items: lineItems,
        // Promo codes are entered on Stripe's hosted page. Each coupon is restricted to its
        // plan's product (`applies_to`), so Stripe refuses a code for the wrong plan.
        allow_promotion_codes: true,
        expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_TTL_SECONDS,
        success_url: `${process.env.BETTER_AUTH_URL}/workspaces/${workspaceId}/settings/billing?success=true`,
        cancel_url: `${process.env.BETTER_AUTH_URL}/workspaces/${workspaceId}/settings/billing?canceled=true`,
        metadata: { workspaceId, plan },
        subscription_data: {
          metadata: { workspaceId },
        },
      })) as CheckoutSessionState;
      createdSession = checkoutSession;
      if (!checkoutSession.url) {
        throw new Error(`Stripe checkout session ${checkoutSession.id} has no hosted URL`);
      }

      // Publish the real session id only if this request still owns the pending
      // claim. If another request took the lock over, this session is expired
      // below rather than left payable.
      const stored = await prisma.workspace.updateMany({
        where: { id: workspaceId, billingCheckoutSessionId: pendingLockId },
        data: {
          billingCheckoutSessionId: checkoutSession.id,
          billingCheckoutSessionCreatedAt: new Date(),
        },
      });
      if (stored.count !== 1) {
        throw new Error(`Checkout lock for workspace ${workspaceId} changed during creation`);
      }
      lockFinalized = true;

      return NextResponse.json({ url: checkoutSession.url });
    } catch (error) {
      if (createdSession) {
        await stripe.checkout.sessions.expire(createdSession.id).catch((expireError) => {
          console.warn(
            `[Billing] Could not expire unclaimed checkout session ${createdSession?.id}:`,
            expireError,
          );
        });
      }
      if (!lockFinalized) {
        await prisma.workspace
          .updateMany({
            where: { id: workspaceId, billingCheckoutSessionId: pendingLockId },
            data: { billingCheckoutSessionId: null, billingCheckoutSessionCreatedAt: null },
          })
          .catch((cleanupError) => {
            console.warn(
              `[Billing] Could not release checkout lock for workspace ${workspaceId}:`,
              cleanupError,
            );
          });
      }
      throw error;
    }
  } catch (error) {
    console.error("Checkout error:", error);
    return NextResponse.json({ error: "Failed to create checkout" }, { status: 500 });
  }
}
export const POST = withImpersonationPolicy(handlePOST);
