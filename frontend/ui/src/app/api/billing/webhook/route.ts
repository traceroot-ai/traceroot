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

/** Statuses a subscription never returns from. */
const DEAD_STATUSES = new Set<string>(["canceled", "incomplete_expired"]);

function isDead(subscription: Stripe.Subscription): boolean {
  return DEAD_STATUSES.has(subscription.status);
}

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
        const eventSubscription = event.data.object as Stripe.Subscription;
        const workspaceId = eventSubscription.metadata.workspaceId;

        if (!workspaceId) {
          console.error("No workspaceId in subscription metadata");
          break;
        }

        const workspace = await prisma.workspace.findUnique({
          where: { id: workspaceId },
          select: { billingSubscriptionId: true },
        });

        if (!workspace) {
          console.warn(
            `Webhook ${event.type}: workspace ${workspaceId} not found (subscription ${eventSubscription.id}). Acknowledging so Stripe stops retrying.`,
          );
          break;
        }

        // A workspace has one billing subscription. An event for another one
        // belongs to a subscription the workspace is not on (for example a
        // duplicate checkout). Keep the current one when it is live and at
        // least as new as this event; a newer live subscription takes over so
        // the workspace does not stay on the older plan when that one ends.
        if (
          workspace.billingSubscriptionId &&
          workspace.billingSubscriptionId !== eventSubscription.id
        ) {
          const current = await stripe.subscriptions.retrieve(workspace.billingSubscriptionId);
          if (!isDead(current) && current.created >= eventSubscription.created) {
            console.warn(
              `Webhook ${event.type}: ignoring subscription ${eventSubscription.id}; workspace ${workspaceId} is on ${current.id}`,
            );
            break;
          }
          if (!isDead(current)) {
            console.warn(
              `Webhook ${event.type}: workspace ${workspaceId} has multiple live subscriptions; switching from ${current.id} to newer ${eventSubscription.id}`,
            );
          }
        }

        // Read the subscription instead of trusting the event body. Stripe does
        // not guarantee delivery order, so a late update for a deleted
        // subscription must not put its plan back on the workspace.
        const subscription = await stripe.subscriptions.retrieve(eventSubscription.id);
        if (isDead(subscription)) {
          console.warn(
            `Webhook ${event.type}: ignoring subscription ${subscription.id}; it is ${subscription.status}`,
          );
          break;
        }

        // The subscription also carries the metered usage prices, and a schedule
        // phase transition recreates the plan item last, so items.data[0] is not
        // reliably the plan. Reading a metered price there maps to the free plan.
        const priceId = findPlanItem(subscription.items.data)?.price.id ?? null;
        const plan = mapPriceIdToPlan(priceId);

        // updateMany rather than update: a workspace that no longer exists must not
        // throw. The where clause is a compare-and-set on the subscription this
        // event was checked against, so a concurrent event that already moved the
        // workspace to a different subscription is not clobbered.
        const data = {
          billingCustomerId: subscription.customer as string,
          billingSubscriptionId: subscription.id,
          billingPriceId: priceId,
          billingStatus: subscription.status, // active, past_due, canceled, etc.
          billingPlan: plan,
          // Store current billing period dates (updated each month when subscription renews)
          billingPeriodStart: new Date(subscription.current_period_start * 1000),
          billingPeriodEnd: new Date(subscription.current_period_end * 1000),
        };
        const { count } = await prisma.workspace.updateMany({
          where: {
            id: workspaceId,
            billingSubscriptionId: workspace.billingSubscriptionId,
          },
          data,
        });

        let applied = count > 0;
        if (!applied) {
          // A concurrent deletion may have cleared the old subscription between
          // the read above and this write. If the workspace is now empty, adopt
          // this subscription; a different non-null id means another
          // subscription won the race.
          const latest = await prisma.workspace.findUnique({
            where: { id: workspaceId },
            select: { billingSubscriptionId: true },
          });
          if (latest?.billingSubscriptionId === null) {
            const retry = await prisma.workspace.updateMany({
              where: { id: workspaceId, billingSubscriptionId: null },
              data,
            });
            applied = retry.count > 0;
          }
        }

        if (!applied) {
          console.warn(
            `Webhook ${event.type}: workspace ${workspaceId} is no longer on subscription ${subscription.id}. Skipping.`,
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

        // Only the workspace's current subscription may reset it. Deleting a
        // duplicate or already-replaced subscription must leave the live plan
        // alone. The where clause makes the check atomic with the write.
        const { count } = await prisma.workspace.updateMany({
          where: { id: workspaceId, billingSubscriptionId: subscription.id },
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
            `Webhook ${event.type}: workspace ${workspaceId} is not on subscription ${subscription.id}. Leaving its plan unchanged.`,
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
