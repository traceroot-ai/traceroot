import type { AlertSeverity, AlertStatus, AlertWindow } from "@traceroot/core";
// Values (not the barrel): this module ships in the client bundle, and the
// barrel evaluates `@prisma/client` through `./constants.ts`.
import {
  ALERT_PARTIAL_SMTP_NOT_CONFIGURED,
  PERMANENT_SLACK_ERROR,
  RETRIES_EXHAUSTED,
  SLACK_CONFIGURATION_FAILURES,
} from "@traceroot/core/alert-delivery";

export type AlertTone = "ok" | "alert" | "warning" | "neutral";

export interface AlertDisplayState {
  label: string;
  tone: AlertTone;
  isPaused: boolean;
  /** Parked as well as paused: both mean no tick will run this rule as it stands. */
  isStopped: boolean;
  /** Why the badge reads what it does. Undefined when the label says it all. */
  detail?: string;
}

export interface AlertDeliveryFix {
  /** Workspace settings tab that can undo the delivery failure. */
  settingsPage: "integrations" | "billing";
  label: string;
}

export interface AlertDisplayInput {
  status: AlertStatus;
  severity: AlertSeverity;
  lastError?: string | null;
  lastEvaluatedAt?: string | Date | null;
  lastNotifyStatus?: string | null;
  lastNotifyError?: string | null;
  /**
   * What the undelivered attempt announced. Null on rows recorded before the
   * attempt's severity was kept: those are never replayed, so the badge must
   * not promise a redelivery for them. Absent reads the same as null.
   */
  lastNotifySeverity?: string | null;
}

const DELIVERED = "DELIVERED";
const COMPENSATED = "COMPENSATED";
const FAILED = "FAILED";

const SEVERITY_DISPLAY: Record<AlertSeverity, { label: string; tone: AlertTone }> = {
  OK: { label: "OK", tone: "ok" },
  ALERT: { label: "Alert", tone: "alert" },
  NO_DATA: { label: "No data", tone: "warning" },
  UNKNOWN: { label: "No data", tone: "warning" },
};

const UNSENT = "The last notification could not be sent.";
const NO_ENTITLEMENT = "no-entitlement";

const DELIVERY_REASONS: Record<string, string> = {
  "no-channel":
    "No Slack channel is set for this workspace, so nothing was sent. Choose one in workspace settings.",
  "no-bot-token":
    "This workspace's Slack connection is incomplete. Reconnect Slack in workspace settings.",
  "bot-token-undecryptable":
    "This workspace's Slack connection is incomplete. Reconnect Slack in workspace settings.",
  "retries-exhausted":
    "Delivery failed after several attempts. Check the configured notification channels.",
  "destinations-changed": "The notification channels changed before delivery.",
  "smtp-not-configured": "Email delivery requires SMTP. Ask an administrator to configure it.",
  "permanent-email-error": "The mail server rejected the alert email. Check the recipient address.",
  "permanent-slack-error":
    "Slack rejected the message. Check the channel still exists and the app is still in it.",
};

function describeDeliveryReason(code: string | null | undefined): string {
  if (!code) return UNSENT;
  if (code.startsWith(NO_ENTITLEMENT)) {
    return "Slack delivery is not included in this workspace's plan.";
  }
  return DELIVERY_REASONS[code] ?? `${UNSENT} (${code})`;
}

const SLACK_FIX: AlertDeliveryFix = { settingsPage: "integrations", label: "Open Slack settings" };

const DELIVERY_FIXES: Record<string, AlertDeliveryFix> = {
  "no-channel": SLACK_FIX,
  "no-bot-token": SLACK_FIX,
  "bot-token-undecryptable": SLACK_FIX,
};

/** Where a reader can go to make the next delivery succeed, when anywhere. */
export function resolveAlertDeliveryFix(alert: AlertDisplayInput): AlertDeliveryFix | undefined {
  const code = alert.lastNotifyError;
  if (!code || !alert.lastNotifyStatus || alert.lastNotifyStatus === DELIVERED) return undefined;
  if (code.startsWith(NO_ENTITLEMENT)) return { settingsPage: "billing", label: "See plans" };
  return DELIVERY_FIXES[code];
}

function notifyStateCondition(severity: string): string {
  const display = Object.prototype.hasOwnProperty.call(SEVERITY_DISPLAY, severity)
    ? SEVERITY_DISPLAY[severity as AlertSeverity]
    : undefined;
  return display
    ? `if the rule's severity is still ${display.label}`
    : "if the rule is still in the same state";
}

/**
 * What the badge says about a notification that never reached Slack, and what
 * happens next. Both halves matter: the worker resends some non-deliveries on
 * the next evaluation (`isAwaitingRedelivery`) and never resends others, so
 * the second sentence is picked by status and reason together, never by
 * status alone.
 *
 * A page the delivery worker took back outlives the error that recorded it:
 * the next successful run clears `lastError` within the minute, and the user
 * still never heard about the breach — which is why this detail rides along
 * on every badge state below.
 */

function describeUndelivered(alert: AlertDisplayInput): string | undefined {
  const status = alert.lastNotifyStatus;
  if (!status) return undefined;
  if (status === DELIVERED) {
    if (alert.lastNotifyError === ALERT_PARTIAL_SMTP_NOT_CONFIGURED)
      return "Delivered to Slack. Email will retry once SMTP is configured.";
    if (alert.lastNotifyError === "partial-email-failed")
      return "Delivered to Slack. Email delivery failed.";
    if (alert.lastNotifyError === "partial-slack-failed")
      return "Delivered by email. Slack delivery failed.";
    return undefined;
  }

  const reason = alert.lastNotifyError ?? null;
  const reasonText = describeDeliveryReason(reason);

  // The worker replays a page only when it knows what the page announced: a
  // row from before the attempt's severity was kept is never replayed, so for
  // those the badge must not promise a redelivery. An empty string reads as
  // unknown, same as null.
  const severity = alert.lastNotifySeverity ?? null;
  const replayable = severity !== null && severity !== "";

  if (status === COMPENSATED) {
    // COMPENSATED is only recorded after a revert succeeds, so the rollback
    // happened. Only a retried transient failure pages again on its own.
    if (reason === RETRIES_EXHAUSTED && replayable) {
      return `${reasonText} It will be sent again on the next evaluation ${notifyStateCondition(severity)}.`;
    }
    // Severity-neutral on purpose: the row says what the attempt announced,
    // never what it reverted to, so a compensated recovery re-emits a
    // recovery, not a breach — and a legacy row says nothing at all.
    return `${reasonText} The alert state was rolled back, so a later evaluation may notify again.`;
  }

  if (status !== FAILED) {
    // A superseded page belongs to an emission a later evaluation replaced,
    // which pages on its own terms. Nothing was rolled back and nothing is
    // resent, so the reason stands alone.
    return reasonText;
  }

  if (reason !== null && SLACK_CONFIGURATION_FAILURES.has(reason)) {
    return replayable
      ? `${reasonText} After the configuration issue is fixed, this notification will be sent on the next evaluation ${notifyStateCondition(severity)}.`
      : `${reasonText} The missed notification will not be sent again; later notifications will deliver once the setting is fixed.`;
  }

  if (reason === RETRIES_EXHAUSTED) {
    // The one rollback that was attempted and failed: reaching here as FAILED
    // means the revert itself failed, since a successful revert records
    // COMPENSATED instead.
    return `${reasonText} The alert it belonged to could not be rolled back.`;
  }

  if (reason === PERMANENT_SLACK_ERROR) {
    return `${reasonText} This notification is not sent again; the rule notifies on its next change of state or renotify interval.`;
  }

  return reasonText;
}

function withDetail(state: AlertDisplayState, extra: string | undefined): AlertDisplayState {
  if (extra === undefined) return state;
  return { ...state, detail: state.detail === undefined ? extra : `${state.detail} ${extra}` };
}

/**
 * Stands in when a parked row carries no reason, so the badge is never mute.
 * The only place this detail states the fix itself: every real parking path
 * (claim.ts's UNEVALUABLE_RULE_ERROR, scheduler.ts's PARKED_RULE_SUFFIX)
 * already says what unparks the rule, so restating it there would repeat the
 * same sentence back to back in one popover.
 */
const PARKED_WITHOUT_REASON =
  "Stopped: this rule's settings cannot be evaluated. Edit and save the rule to start it again.";

/**
 * Parked, then paused, then failing, then never run, each outranking the
 * severity beneath it: a severity is a report about a run, and these four say
 * the run did not happen. Parked leads because it is the only one of them that
 * no amount of waiting resolves.
 */
export function resolveAlertDisplayState(alert: AlertDisplayInput): AlertDisplayState {
  if (alert.status === "PARKED") {
    return {
      label: "Parked",
      tone: "warning",
      isPaused: false,
      isStopped: true,
      // Not "it will retry": that is the sentence this status exists to stop
      // telling. The error already says what unparks the rule, so this adds
      // nothing to it beyond the "Stopped:" framing.
      detail: alert.lastError ? `Stopped: ${alert.lastError}.` : PARKED_WITHOUT_REASON,
    };
  }

  if (alert.status === "PAUSED") {
    return { label: "Paused", tone: "neutral", isPaused: true, isStopped: true };
  }

  const undelivered = describeUndelivered(alert);

  if (alert.lastError) {
    return withDetail(
      {
        label: "Failing",
        tone: "alert",
        isPaused: false,
        isStopped: false,
        detail: `Last run failed: ${alert.lastError}. It will retry next minute; if this persists, check the rule's filters and measure.`,
      },
      undelivered,
    );
  }

  // Strict: an omitted field means the caller is asking for a plain severity
  // badge, which is not the same as a rule that has never run.
  if (alert.lastEvaluatedAt === null) {
    return withDetail(
      {
        label: "No data",
        tone: "warning",
        isPaused: false,
        isStopped: false,
        detail: "This rule has not run yet. Its first result appears within a minute.",
      },
      undelivered,
    );
  }

  const severity = SEVERITY_DISPLAY[alert.severity] ?? SEVERITY_DISPLAY.UNKNOWN;
  return withDetail({ ...severity, isPaused: false, isStopped: false }, undelivered);
}

export function formatAlertWindow(window: AlertWindow | string): string {
  return `Last ${window}`;
}
