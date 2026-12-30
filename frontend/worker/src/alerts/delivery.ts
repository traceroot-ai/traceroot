import {
  ALERT_PARTIAL_SMTP_NOT_CONFIGURED,
  type AlertDeliveryTargets,
  type AlertSeverity,
} from "@traceroot/core";
import { emailRecipientsAllowed } from "@traceroot/core/smtp";
import type { AlertRule } from "./rule.js";

export const SLACK_CONFIGURATION_FAILURES: ReadonlySet<string> = new Set([
  "no-channel",
  "no-bot-token",
  "bot-token-undecryptable",
]);
export const RETRIES_EXHAUSTED = "retries-exhausted";

/** Only retry a standing emission, and only the routes it still owes. */
export function redeliveryTargets(
  rule: AlertRule,
  severity: AlertSeverity,
): AlertDeliveryTargets | undefined {
  const { state, lastDelivery } = rule;
  const { status, error, at, slackUpdatedAt } = lastDelivery;
  if (
    !error ||
    !at ||
    !state.alertedAt ||
    at < state.alertedAt ||
    lastDelivery.severity !== severity
  )
    return;
  // A stored SMTP failure can predate the recipient policy. Retrying a blocked
  // address would move alertedAt on every tick and delay the next Slack reminder.
  let targets = rule.targets ?? { slack: "" };
  if (targets.email && !emailRecipientsAllowed([targets.email])) {
    if (targets.slack === undefined) return;
    targets = { slack: targets.slack };
  }
  const slackRepaired = slackUpdatedAt !== null && slackUpdatedAt > at;
  const smtpAvailable = Boolean(process.env.TRACEROOT_SMTP_URL?.trim());
  if (status === "DELIVERED") {
    if (error === "partial-slack-failed" && targets.slack !== undefined && slackRepaired)
      return { slack: targets.slack };
    if (error === ALERT_PARTIAL_SMTP_NOT_CONFIGURED && targets.email && smtpAvailable)
      return { email: targets.email };
  }
  if (status === "COMPENSATED" && error === RETRIES_EXHAUSTED) return targets;
  if (status === "FAILED") {
    // Both routes can fail in the same attempt. Email runs last and may own
    // the recorded error even when reconnecting Slack can deliver the page.
    if (
      slackRepaired &&
      targets.slack !== undefined &&
      (SLACK_CONFIGURATION_FAILURES.has(error) ||
        error === "smtp-not-configured" ||
        error === "email-policy-blocked" ||
        error === "permanent-email-error")
    )
      return targets;
    if (error === "smtp-not-configured" && targets.email && smtpAvailable) return targets;
  }
}
