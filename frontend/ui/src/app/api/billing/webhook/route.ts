import { NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import {
  prisma,
  getStripeOrThrow,
  mapPriceIdToPlan,
  findPlanItem,
  PlanType,
} from "@traceroot/core";
import Stripe from "stripe";

export async function POST(req: NextRequest) {
  const body = await req.text();
  const headersList = await headers();
  const signature = headersList.get("stripe-signature");

  if (!signature || !process.env.STRIPE_WEBHOOK_SIGNING_SECRET) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  const stripe = getStripeOrThrow();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SIGNING_SECRET,
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  try {
    switch (event.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        // Handles: new subscription, plan changes, payment status changes
        // Stripe auto-updates subscription.status on payment success/failure
        let subscription = event.data.object as Stripe.Subscription;
        const workspaceId = subscription.metadata.workspaceId;

        if (!workspaceId) {
          console.error("No workspaceId in subscription metadata");
          break;
        }

        // If billing period dates are missing, fetch full subscription from Stripe
        if (!subscription.current_period_start || !subscription.current_period_end) {
          console.log(
            `Billing period missing in webhook, fetching subscription ${subscription.id}`,
          );
          subscription = await stripe.subscriptions.retrieve(subscription.id);
        }

        // The subscription also carries the metered usage prices, and a schedule
        // phase transition recreates the plan item last, so items.data[0] is not
        // reliably the plan. Reading a metered price there maps to the free plan.
        const priceId = findPlanItem(subscription.items.data)?.price.id ?? null;
        // Only a subscription that is actually paying maps its price to a
        // plan. Every other status grants no paid entitlements, whatever
        // price it still carries: incomplete and unpaid mean payment never
        // completed, paused grants nothing while paused, and
        // incomplete_expired / canceled mean it has ended (the deleted event
        // is not guaranteed to follow).
        // past_due is the one exception, and it is a grace window for the
        // plan the workspace already holds, not for the price Stripe now
        // carries: a failed change-plan upgrade leaves the subscription
        // past_due on the NEW price, and mapping that price would grant the
        // unpaid upgrade. So past_due keeps the stored plan; a successful
        // dunning retry restores active and the price mapping resumes.
        let plan: PlanType;
        if (subscription.status === "active" || subscription.status === "trialing") {
          plan = mapPriceIdToPlan(priceId);
        } else if (subscription.status === "past_due") {
          const current = await prisma.workspace.findUnique({
            where: { id: workspaceId },
            select: { billingPlan: true },
          });
          plan = (current?.billingPlan as PlanType | undefined) ?? PlanType.FREE;
        } else {
          plan = PlanType.FREE;
        }

        // updateMany rather than update: a workspace that no longer exists must not
        // throw. See the `count === 0` branch below.
        const { count } = await prisma.workspace.updateMany({
          where: { id: workspaceId },
          data: {
            billingCustomerId: subscription.customer as string,
            billingSubscriptionId: subscription.id,
            billingPriceId: priceId,
            billingStatus: subscription.status, // active, past_due, canceled, etc.
            billingPlan: plan,
            // Store current billing period dates (updated each month when subscription renews)
            billingPeriodStart: new Date(subscription.current_period_start * 1000),
            billingPeriodEnd: new Date(subscription.current_period_end * 1000),
          },
        });

        if (count === 0) {
          console.warn(
            `Webhook ${event.type}: workspace ${workspaceId} not found (subscription ${subscription.id}) — acknowledging so Stripe stops retrying`,
          );
          break;
        }

        console.log(
          `Subscription ${event.type} for workspace ${workspaceId}, plan: ${plan}, status: ${subscription.status}, period: ${subscription.current_period_start} - ${subscription.current_period_end}`,
        );
        break;
      }

      case "customer.subscription.deleted": {
        // Subscription ended (cancelled, expired, etc.)
        const subscription = event.data.object as Stripe.Subscription;
        const workspaceId = subscription.metadata.workspaceId;

        if (!workspaceId) {
          console.error("No workspaceId in subscription metadata");
          break;
        }

        const { count } = await prisma.workspace.updateMany({
          where: { id: workspaceId },
          data: {
            billingSubscriptionId: null,
            billingPriceId: null,
            billingStatus: null,
            billingPlan: PlanType.FREE,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        });

        if (count === 0) {
          console.warn(
            `Webhook ${event.type}: workspace ${workspaceId} not found (subscription ${subscription.id}) — acknowledging so Stripe stops retrying`,
          );
          break;
        }

        console.log(`Subscription deleted for workspace ${workspaceId}, reverted to free plan`);
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error("Webhook processing error:", error);
    return NextResponse.json({ error: "Webhook failed" }, { status: 500 });
  }
}
