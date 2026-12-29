import type Stripe from "stripe";

// Bounds each call: a caller may be holding a database transaction open.
const REQUEST_OPTIONS = { timeout: 3_000, maxNetworkRetries: 0 } as const;

/**
 * Stop a subscription from renewing. It ends with the period already paid for,
 * the same as a downgrade to Free. Safe to call again, and a subscription that
 * has already ended or that Stripe does not know has nothing left to stop.
 * Any other Stripe failure is thrown.
 */
export async function stopSubscriptionRenewal(
  stripe: Stripe,
  subscriptionId: string,
): Promise<void> {
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId, {}, REQUEST_OPTIONS);
  } catch (e) {
    if ((e as { code?: string } | null)?.code === "resource_missing") return;
    throw e;
  }
  if (subscription.status === "canceled" || subscription.status === "incomplete_expired") return;

  // The first payment never went through, so there is no paid period to run out.
  if (subscription.status === "incomplete") {
    await stripe.subscriptions.cancel(subscriptionId, {}, REQUEST_OPTIONS);
    return;
  }

  // A pending plan change owns the subscription until its schedule is released.
  const { schedule } = subscription;
  if (schedule) {
    const scheduleId = typeof schedule === "string" ? schedule : schedule.id;
    await stripe.subscriptionSchedules.release(scheduleId, {}, REQUEST_OPTIONS);
  }
  if (subscription.cancel_at_period_end) return;
  await stripe.subscriptions.update(
    subscriptionId,
    { cancel_at_period_end: true },
    REQUEST_OPTIONS,
  );
}
