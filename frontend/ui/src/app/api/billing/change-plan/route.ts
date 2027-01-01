import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { getRequestSession } from "@/lib/request-session";
import { parseJsonObject } from "@/lib/route-helpers";
import {
  prisma,
  getStripeOrThrow,
  getPlanConfig,
  isUpgrade,
  isEntitledStatus,
  PlanType,
  METERED_PRICE_ENV_VARS,
  getMeteredPriceIds,
  findPlanItem,
  discountsToKeepForPlan,
} from "@traceroot/core";

async function handlePOST(req: NextRequest) {
  try {
    const session = await getRequestSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { body, error } = await parseJsonObject(req);
    if (error) return error;
    const workspaceId = body.workspaceId;
    if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
      return NextResponse.json({ error: "workspaceId required" }, { status: 400 });
    }
    const newPlan = body.newPlan as PlanType;
    const newPlanConfig = getPlanConfig(newPlan as PlanType);

    // Get workspace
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
    const currentPlan = workspace.billingPlan as PlanType;

    console.log("Change plan request:", {
      currentPlan,
      newPlan,
      isUpgradeResult: isUpgrade(currentPlan, newPlan as PlanType),
      subscriptionId: workspace.billingSubscriptionId,
      newPriceId: newPlanConfig.billingPriceId,
    });

    // Case 0: Same plan, nothing to do
    if (currentPlan === newPlan) {
      return NextResponse.json({ success: true, message: "Already on this plan" });
    }

    // Case 1: Downgrade to free = cancel subscription at period end
    if (newPlan === PlanType.FREE) {
      if (!workspace.billingSubscriptionId) {
        // Already on free, nothing to do
        return NextResponse.json({ success: true, message: "Already on free plan" });
      }

      // First, release any existing schedule
      const subscription = await stripe.subscriptions.retrieve(workspace.billingSubscriptionId);
      if (subscription.schedule) {
        const scheduleId =
          typeof subscription.schedule === "string"
            ? subscription.schedule
            : subscription.schedule.id;
        await stripe.subscriptionSchedules.release(scheduleId);
      }

      // Cancel at period end (user keeps access until period ends)
      await stripe.subscriptions.update(workspace.billingSubscriptionId, {
        cancel_at_period_end: true,
      });

      return NextResponse.json({
        success: true,
        message: "Subscription will be canceled at period end",
      });
    }

    // Case 2: No subscription yet = need to go through checkout
    if (!workspace.billingSubscriptionId) {
      return NextResponse.json(
        {
          error: "No subscription. Use checkout endpoint instead.",
          redirect: "/api/billing/checkout",
        },
        { status: 400 },
      );
    }

    // Case 3: Has subscription, changing to another paid plan
    const subscription = await stripe.subscriptions.retrieve(workspace.billingSubscriptionId, {
      expand: ["discounts"],
    });
    // Discounts on the subscription (promo codes). Unexpanded entries are bare ids
    // with no coupon to read, so they are left alone.
    const activeDiscounts = (subscription.discounts ?? []).filter(
      (d): d is Exclude<typeof d, string> => typeof d !== "string",
    );

    // All metered usage price IDs — must be excluded when finding the plan item,
    // and preserved across plan changes / downgrade schedules so meter events
    // continue to bill correctly.
    for (const envName of METERED_PRICE_ENV_VARS) {
      if (!process.env[envName]) {
        // Loud warning so prod misconfig surfaces. If the existing subscription
        // has a real metered item with this missing-from-env ID, plan-item
        // detection below will treat it as the plan item — wrong, and likely
        // surfaces as a 500 ("Plan subscription item not found").
        console.warn(
          `[Billing] ${envName} is not set — plan-item detection and downgrade ` +
            `schedule preservation will treat this meter as missing.`,
        );
      }
    }
    const meteredPriceIds = getMeteredPriceIds();
    const planItem = findPlanItem(subscription.items.data, meteredPriceIds);

    if (!planItem) {
      return NextResponse.json({ error: "Plan subscription item not found" }, { status: 500 });
    }

    const subscriptionItemId = planItem.id;
    // Existing metered items on the subscription — used to preserve them
    // across downgrade schedules (Stripe replaces phase.items, so we must
    // re-include the metered prices in each phase or they get dropped).
    const existingMeteredPriceIds = subscription.items.data
      .map((item) => item.price.id)
      .filter((priceId) => meteredPriceIds.has(priceId));

    // If subscription is set to cancel, remove that first
    if (subscription.cancel_at_period_end) {
      await stripe.subscriptions.update(workspace.billingSubscriptionId, {
        cancel_at_period_end: false,
      });
    }

    if (isUpgrade(currentPlan, newPlan as PlanType)) {
      // UPGRADE: Immediate change with proration
      // First, release any existing schedule (e.g., pending downgrade)
      if (subscription.schedule) {
        const scheduleId =
          typeof subscription.schedule === "string"
            ? subscription.schedule
            : subscription.schedule.id;
        await stripe.subscriptionSchedules.release(scheduleId);
      }

      console.log("Upgrading subscription:", {
        subscriptionId: workspace.billingSubscriptionId,
        itemId: subscriptionItemId,
        newPriceId: newPlanConfig.billingPriceId,
      });

      const updatedSub = await stripe.subscriptions.update(workspace.billingSubscriptionId!, {
        items: [
          {
            id: subscriptionItemId,
            price: newPlanConfig.billingPriceId,
            quantity: planItem.quantity ?? 1, // Preserve current usage quantity
          },
        ],
        proration_behavior: "always_invoice",
        // Stripe applies the upgrade only once its invoice is paid. Otherwise it switches
        // the price first, and a retry after a declined card invoices $0 and looks paid.
        payment_behavior: "pending_if_incomplete",
        // Reset billing cycle to upgrade moment so usage quotas start fresh on
        // the new plan. Matches Free→Paid behavior. Stripe handles money
        // symmetrically via proration — customer pays full new-plan price
        // minus refund for unused old-plan time.
        billing_cycle_anchor: "now",
        // A promo discount tied to another plan ends with the upgrade, in the same
        // update, so the proration invoice is priced without it. Discounts tied to
        // the new plan or not tied to a plan stay. Left out entirely when there is none.
        ...(activeDiscounts.length > 0
          ? (() => {
              const keep = discountsToKeepForPlan(activeDiscounts, newPlan);
              return { discounts: keep.length > 0 ? keep.map((id) => ({ discount: id })) : "" };
            })()
          : {}),
      });

      console.log("Stripe subscription updated:", {
        id: updatedSub.id,
        status: updatedSub.status,
        currentPriceId: findPlanItem(updatedSub.items.data, meteredPriceIds)?.price.id,
      });

      // Update database immediately for better UX (webhook will also update, but may be delayed).
      // An unpaid upgrade stays in `pending_update` while the status can still be `active`.
      // The webhook grants the new plan once payment succeeds.
      const paid =
        !updatedSub.pending_update &&
        (updatedSub.status === "active" || updatedSub.status === "trialing");
      const keepsCurrentPlan = !paid && isEntitledStatus(updatedSub.status);
      await prisma.workspace.update({
        where: { id: workspaceId },
        data: {
          ...(paid ? { billingPriceId: newPlanConfig.billingPriceId } : {}),
          ...(keepsCurrentPlan ? {} : { billingPlan: paid ? newPlan : PlanType.FREE }),
          billingStatus: updatedSub.status,
        },
      });

      return NextResponse.json(
        paid
          ? { success: true, message: "Upgraded immediately" }
          : {
              success: false,
              message: "Upgrade is pending — the payment has not gone through yet.",
            },
      );
    } else {
      // DOWNGRADE to lower paid plan: Schedule change at period end
      // First, release any existing schedule (release just detaches, cancel can affect subscription)
      if (subscription.schedule) {
        const scheduleId =
          typeof subscription.schedule === "string"
            ? subscription.schedule
            : subscription.schedule.id;
        await stripe.subscriptionSchedules.release(scheduleId);
      }

      // Create schedule for downgrade
      const schedule = await stripe.subscriptionSchedules.create({
        from_subscription: workspace.billingSubscriptionId!,
      });

      // Preserve metered items on both phases — Stripe replaces `phase.items`
      // wholesale, so anything we don't include here gets dropped at the
      // phase boundary, breaking downstream billing for those meters.
      const meteredPhaseItems = existingMeteredPriceIds.map((priceId) => ({ price: priceId }));
      await stripe.subscriptionSchedules.update(schedule.id, {
        phases: [
          {
            items: [
              { price: planItem.price.id, quantity: planItem.quantity ?? 1 },
              ...meteredPhaseItems,
            ],
            // Phases are replaced wholesale, so the current discount must be passed
            // again or it is dropped. It only covers the current phase: a plan-bound
            // discount belongs to the higher plan being left.
            ...(activeDiscounts.length > 0
              ? { discounts: activeDiscounts.map((d) => ({ discount: d.id })) }
              : {}),
            start_date: schedule.phases[0].start_date,
            end_date: subscription.current_period_end,
          },
          {
            items: [{ price: newPlanConfig.billingPriceId, quantity: 1 }, ...meteredPhaseItems],
            start_date: subscription.current_period_end,
          },
        ],
      });

      return NextResponse.json({
        success: true,
        message: "Downgrade scheduled for next billing period",
      });
    }
  } catch (error) {
    console.error("Change plan error:", error);
    return NextResponse.json({ error: "Failed to change plan" }, { status: 500 });
  }
}
export const POST = withImpersonationPolicy(handlePOST);
