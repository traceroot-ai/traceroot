import type Stripe from "stripe";
import { PLANS } from "./plans.ts";
import { getMeteredPriceIds, METERED_PRICE_ENV_VARS } from "./subscriptionItems.ts";
import { getStripeOrThrow } from "./stripe.ts";

export class OfferError extends Error {
  constructor(message = "Check the code or contact the partner.") {
    super(message);
  }
}

export function normalizeCode(input: string) {
  const trimmed = input.trim();
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed)) throw new OfferError();
  return trimmed.toUpperCase();
}

export function checkoutExpiry(start: number, deadline: number) {
  if (start >= deadline) throw new OfferError();
  return Math.max(start + 1800, Math.min(start + 3600, deadline));
}

function monthly(price: Stripe.Price) {
  return (
    price.active &&
    price.currency === "usd" &&
    price.recurring?.interval === "month" &&
    price.recurring.interval_count === 1
  );
}

export function validateOffer(
  plan: string,
  coupon: Stripe.Coupon,
  price: Stripe.Price,
  meters: Stripe.Price[],
) {
  const {
    percent_off: percentOff,
    amount_off: amountOff,
    duration_in_months: months,
    applies_to: scope,
  } = coupon;
  const tag = coupon.metadata?.plan;
  const productId = typeof price.product === "string" ? price.product : price.product.id;
  const hasPercent = typeof percentOff === "number" && percentOff > 0 && percentOff <= 100;
  const hasAmount =
    typeof amountOff === "number" && amountOff > 0 && coupon.currency?.toLowerCase() === "usd";
  if (
    !coupon.valid ||
    coupon.duration !== "repeating" ||
    !months ||
    hasPercent === hasAmount ||
    (coupon.redeem_by && coupon.redeem_by <= Date.now() / 1000) ||
    (coupon.max_redemptions && coupon.times_redeemed >= coupon.max_redemptions) ||
    (tag && tag.toLowerCase() !== plan) ||
    scope?.products.length !== 1 ||
    scope.products[0] !== productId ||
    !monthly(price) ||
    price.recurring?.usage_type !== "licensed" ||
    meters.some((m) => {
      const meterProduct = typeof m.product === "string" ? m.product : m.product.id;
      return !monthly(m) || meterProduct === productId || m.recurring?.usage_type !== "metered";
    })
  )
    throw new OfferError();
  const first = price.tiers?.[0];
  const regular = first ? (first.flat_amount ?? 0) + (first.unit_amount ?? 0) : price.unit_amount;
  if (!regular || price.transform_quantity || (hasAmount && amountOff > regular))
    throw new OfferError();
  const due = hasPercent
    ? regular - Math.round((regular * percentOff) / 100)
    : regular - amountOff!;
  if (due < 0 || due >= regular) throw new OfferError();
  const percent = hasPercent ? percentOff : Math.round(((regular - due) / regular) * 100);
  return { plan, regular, due, percent, months };
}

export async function getOffer(plan: string, couponId: string) {
  if (plan !== "starter" && plan !== "pro") throw new OfferError();
  const stripe = getStripeOrThrow();
  const priceId = PLANS[plan].billingPriceId;
  const meters = [...getMeteredPriceIds()];
  if (!priceId || meters.length !== METERED_PRICE_ENV_VARS.length)
    throw new Error("Missing billing prices");
  const [coupon, price, usage] = await Promise.all([
    stripe.coupons.retrieve(couponId, { expand: ["applies_to"] }),
    stripe.prices.retrieve(priceId, { expand: ["tiers"] }),
    Promise.all(meters.map((id) => stripe.prices.retrieve(id))),
  ]);
  const terms = validateOffer(plan, coupon, price, usage);
  return { terms, priceId, meters };
}
