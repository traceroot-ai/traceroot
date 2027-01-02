// Server-only email plumbing, reached as `@traceroot/core/email`. Kept off the
// main barrel because it imports node:crypto (see the note in ../../index.ts).
export {
  sendEmail,
  resendConfig,
  isProductMailConfigured,
  ensureContact,
  setTopicSubscription,
  PRODUCT_FOOTER_SLOT,
  type EmailKind,
  type OutboundEmail,
  type SendResult,
  type SendSkipReason,
  type ResendConfig,
  type ResendOptions,
  type TopicSubscription,
} from "./resend.ts";
export {
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  unsubscribeHeaders,
  UNSUBSCRIBE_PATH,
  type UnsubscribeTokenCheck,
} from "./unsubscribe.ts";
export { type EmailSendClient } from "./send-record.ts";
export {
  addressHashes,
  hasHardBounce,
  isBounceCheckConfigured,
  recordHardBounce,
} from "./hard-bounce.ts";
export { sendOnce, type SendOnceResult } from "./send-once.ts";
export {
  audienceSettings,
  isNewsletterBroadcast,
  removeBouncedMember,
  retryBounceRemovals,
  localExclusion,
  providerState,
  runNewsletterAudience,
  NEWSLETTER_DELAY_MS,
  type AudienceMode,
  type AudienceRun,
  type AudienceSettings,
  type Exclusion,
} from "./newsletter.ts";
export {
  deletedAlertEmailFingerprint,
  metricAlertEmail,
  metricAlertClosedEmail,
} from "../metric-alert-email.ts";
