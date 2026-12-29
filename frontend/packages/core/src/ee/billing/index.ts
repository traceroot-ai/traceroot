// Stripe client
export { stripe, getStripeOrThrow } from "./stripe.ts";
export { stopSubscriptionRenewal } from "./cancelSubscription.ts";

// Plans and entitlements (single source of truth)
export {
  // Constants
  PLANS,
  ENTITLEMENTS,
  SEAT_LIMITS,
  USAGE_CONFIG,
  EVENT_QUOTAS,
  AI_RUN_QUOTAS,
  RCA_RUN_QUOTAS,
  DETECTOR_RUN_QUOTAS,
  DETECTOR_HOSTED_LLM_FREE_THRESHOLD,
  LOOP_HOSTED_LLM_FREE_THRESHOLD,
  LOOP_RUN_QUOTAS,
  RETENTION_DAYS,
  FAIL_CLOSED_RETENTION_DAYS,
  getRetentionDays,
  PlanType,
  // Types
  type PlanConfig,
  type PlanFeature,
  type Entitlement,
  // Plan helpers
  getPlanConfig,
  planFeatures,
  getPlanOrder,
  mapPriceIdToPlan,
  isEntitledStatus,
  isEndedStatus,
  planForSubscription,
  isUpgrade,
  isDowngrade,
  // Entitlement helpers
  hasEntitlement,
  getEntitlements,
  requireEntitlement,
  // Seat enforcement
  getSeatLimit,
  canAddSeat,
  requireSeatAvailable,
  // Billing gate
  isBillingEnabled,
  // Free plan blocking
  isFreePlanBlocked,
  isIngestionBlocked,
  isAiRunBlocked,
  isRcaRunBlocked,
  isDetectorRunBlocked,
  isLoopRunBlocked,
} from "./plans.ts";

// Locating the plan price among a subscription's metered items
export { METERED_PRICE_ENV_VARS, getMeteredPriceIds, findPlanItem } from "./subscriptionItems.ts";

// Free-plan usage-quota notification decision (pure helper + types)
export {
  USAGE_WARNING_RATIO,
  decideUsageNotification,
  type UsageMeter,
  type UsageNotificationState,
  type UsageNotificationDecision,
} from "./usageNotifications.ts";

// Promo codes: plan-bound Stripe promotion codes (entered on hosted Checkout)
export { discountsToKeepForPlan } from "./promoCodes.ts";
