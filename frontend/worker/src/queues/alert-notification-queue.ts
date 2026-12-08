import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import type {
  AlertCloseReason,
  AlertDeliveryTargets,
  AlertFilter,
  AlertPendingClose,
  AlertSeverity,
  AlertThresholdOperator,
  AlertWindow,
} from "@traceroot/core";

export { createRedisConnection } from "./detector-run-queue.js";

export const ALERT_NOTIFICATION_QUEUE = "alert-notification";

/** Undoes what the scheduler committed. Epoch ms, not Date: the job round-trips through JSON. */
export interface AlertEmissionClaim {
  /** The boundary the emission evaluated, which is also the `alertedAt` it wrote. */
  evaluatedAt: number;
  priorSeverity: AlertSeverity;
  priorSeverityChangedAt: number | null;
  priorAlertedAt: number | null;
}

export interface AlertNotification {
  targets?: AlertDeliveryTargets;
  /** A sibling already received the event, including on a previous delivery cycle. */
  delivered?: boolean;
  alertId: string;
  projectId: string;
  name: string;
  severity: AlertSeverity;
  previousSeverity: AlertSeverity;
  /** Null when the window produced no value (NO_DATA). */
  value: number | null;
  threshold: number;
  thresholdOperator: AlertThresholdOperator;
  measure: string;
  aggregation: string;
  window: AlertWindow;
  windowStart: Date;
  windowEnd: Date;
  // Optional: jobs enqueued before this field existed render without their filters.
  filters?: readonly AlertFilter[];
  // Optional: jobs enqueued before this field existed are delivered but never compensated.
  emission?: AlertEmissionClaim;
  /**
   * The close of the page this rule held before the state it is now paging from. Set
   * when both came out of one tick, and posted by this same job ahead of the page: as
   * two jobs they race on a concurrent consumer, and a page that lands first reads as
   * the one the close then ends.
   */
  closeFirst?: AlertPendingClose;
}

export interface AlertRouteFailure {
  channel: keyof AlertDeliveryTargets;
  reason: string;
  target?: string;
}

/** The same notification as it survives Redis: JSON carries no Date. */
export interface AlertNotificationJob extends Omit<AlertNotification, "windowStart" | "windowEnd"> {
  failedChannel?: keyof AlertDeliveryTargets;
  failure?: AlertRouteFailure;
  windowStart: number;
  windowEnd: number;
}

/**
 * The close of a page an edit or a resume discarded. It reports on no evaluation, so
 * it carries the marker it was taken from instead of a window and an emission claim:
 * that is what a close that reached nobody is put back as.
 */
export interface AlertCloseJob {
  kind: "close";
  targets?: AlertDeliveryTargets;
  alertId: string;
  projectId: string;
  name: string;
  reason: AlertCloseReason;
  actorUserId: string;
  /** ISO, as the marker stores it. */
  at: string;
  /** Delivery cycles already spent on this close, as the marker counts them. */
  resends?: number;
}

/** Everything the queue carries. A job enqueued before `kind` existed is a notification. */
export type AlertQueueJob = AlertNotificationJob | AlertCloseJob;

export function isAlertCloseJob(job: AlertQueueJob): job is AlertCloseJob {
  return "kind" in job && job.kind === "close";
}

/**
 * Twelve attempts on a capped exponential is about 30 minutes: long enough to ride out an
 * outage, capped per gap so a recovered Slack is not waited on. Exhausting it reverts the rule.
 */
export const ALERT_NOTIFICATION_ATTEMPTS = 12;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 300_000;

export function alertNotificationBackoff(attemptsMade: number): number {
  const doublings = Math.max(0, attemptsMade - 1);
  return Math.min(BACKOFF_BASE_MS * 2 ** doublings, BACKOFF_CAP_MS);
}

/** Permanent failures are handled in the processor; these attempts are for transient ones. */
export const ALERT_NOTIFICATION_JOB_OPTIONS: JobsOptions = {
  attempts: ALERT_NOTIFICATION_ATTEMPTS,
  backoff: { type: "alert-capped" },
  removeOnComplete: { age: 6 * 3600 },
  removeOnFail: 100,
};

export function createAlertNotificationQueue(connection: Redis): Queue<AlertQueueJob> {
  return new Queue<AlertQueueJob>(ALERT_NOTIFICATION_QUEUE, {
    connection,
    defaultJobOptions: ALERT_NOTIFICATION_JOB_OPTIONS,
  });
}
