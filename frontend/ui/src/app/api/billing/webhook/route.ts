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
    if (event.type === "invoice.paid") {
      const invoice = event.data.object;
      if (
        invoice.subscription_details?.metadata?.promoCodeId &&
        typeof invoice.subscription === "string"
      ) {
        const { reconcileSubscription } = await import("@traceroot/core/settlement");
        await reconcileSubscription(invoice.subscription);
      }
    }
    if (event.type === "checkout.session.expired" || event.type === "checkout.session.completed") {
      if (event.data.object.metadata?.promoCodeId) {
        const { reconcileSession } = await import("@traceroot/core/settlement");
        await reconcileSession(event.data.object.id);
      }
    }
    if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    ) {
      if (event.data.object.metadata.promoCodeId || event.data.object.metadata.attemptId) {
        const { reconcileSubscription } = await import("@traceroot/core/settlement");
        await reconcileSubscription(event.data.object.id);
        return NextResponse.json({ received: true });
      }
    }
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
        const plan = mapPriceIdToPlan(priceId);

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
