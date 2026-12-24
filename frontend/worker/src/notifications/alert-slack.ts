import { Queue, Worker, type Job } from "bullmq";
import {
  ALERT_CLOSE_MAX_RESENDS,
  ALERT_PARTIAL_SMTP_NOT_CONFIGURED,
  decryptKey,
  prisma,
  deliveredAlertTargets,
  type AlertDeliveryTargets,
  type AlertStatus,
} from "@traceroot/core";
import {
  deletedAlertEmailFingerprint,
  metricAlertEmail,
  metricAlertClosedEmail,
} from "@traceroot/core/email";
import { prepareSmtpEmail } from "@traceroot/core/smtp";
import {
  alertUrl,
  describeAlertOutcome,
  buildAlertBlocks,
  buildAlertClosedBlocks,
  createSlackClient,
  resolveAlertChannel,
  type WebClient,
} from "@traceroot/slack";
import {
  ALERT_NOTIFICATION_QUEUE,
  alertNotificationBackoff,
  createAlertNotificationQueue,
  createRedisConnection,
  isAlertCloseJob,
  type AlertCloseJob,
  type AlertEmissionClaim,
  type AlertNotification,
  type AlertNotificationJob,
  type AlertQueueJob,
  type AlertRouteFailure,
} from "../queues/alert-notification-queue.js";
import {
  clearAlertPageDelivered,
  recordAlertNotifyOutcome,
  recordAlertPageDelivered,
  restoreAlertPendingClose,
  type AlertPageDelivery,
  type AlertNotifyOutcome,
  type AlertNotifyStatus,
} from "../alerts/claim.js";
import { RETRIES_EXHAUSTED, SLACK_CONFIGURATION_FAILURES } from "../alerts/delivery.js";
import { revertAlertEmission } from "../alerts/emission.js";
import { logError, logInfo } from "../alerts/log.js";

const APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

type SlackAttachments = Extract<
  NonNullable<Parameters<WebClient["chat"]["postMessage"]>[0]>,
  { attachments: unknown }
>["attachments"];

let notificationQueue: Queue<AlertQueueJob> | null = null;
function getNotificationQueue(): Queue<AlertQueueJob> {
  if (!notificationQueue) {
    // A producer connection must not retry forever: an unfailable command is one the
    // caller can never compensate for.
    notificationQueue = createAlertNotificationQueue(
      createRedisConnection({ maxRetriesPerRequest: 3 }),
    );
  }
  return notificationQueue;
}

const ENQUEUE_ATTEMPTS = 3;
const ENQUEUE_RETRY_DELAY_MS = 200;
const ENQUEUE_TIMEOUT_MS = 2_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ioredis buffers commands issued while disconnected, so an `add` during an outage never
 * settles, and the tick is one awaited chain: it stops every remaining rule on the platform.
 */
async function addWithTimeout(id: string, job: AlertQueueJob): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms for ${id}`)),
      ENQUEUE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([getNotificationQueue().add(id, job, { jobId: id }), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The queue's `attempts` only cover a job that has landed in Redis, so a brief outage would
 * drop it.
 */
async function addWithRetry(id: string, job: AlertQueueJob): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      await addWithTimeout(id, job);
      return;
    } catch (error) {
      lastError = error;
      logError(`enqueue attempt ${attempt}/${ENQUEUE_ATTEMPTS} failed for ${id}`, error);
      if (attempt < ENQUEUE_ATTEMPTS) await delay(ENQUEUE_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`alert notification enqueue failed for ${id}`);
}

/** The jobId is the alert and its window, which BullMQ dedupes on, so no duplicate job. */
export async function enqueueAlertNotification(payload: AlertNotification): Promise<void> {
  const job: AlertNotificationJob = {
    ...payload,
    windowStart: payload.windowStart.getTime(),
    windowEnd: payload.windowEnd.getTime(),
  };
  await addWithRetry(`alert-${job.alertId}-${job.windowEnd}`, job);
}

/**
 * The jobId is unique per call on purpose. The marker the caller took is what stops a
 * second close, and BullMQ dedupes against finished jobs too: an id built from the
 * marker would swallow the resend of a close that was put back after reaching nobody.
 */
export async function enqueueAlertClose(close: Omit<AlertCloseJob, "kind">): Promise<void> {
  await addWithRetry(`alert-close-${close.alertId}-${Date.now()}`, { ...close, kind: "close" });
}

const ACTIVE: AlertStatus = "ACTIVE";

/** A blocked job carries the outcome to record, since what to record is why it is blocked. */
const sendSelect = {
  status: true,
  severity: true,
  alertedAt: true,
  slackEnabled: true,
  emailRecipient: true,
  pageDeliveredAt: true,
  pageEmailRecipient: true,
  pageSlackChannelId: true,
  slackDeliveredEmissionAt: true,
  emailDeliveredEmissionAt: true,
  project: { select: { name: true, deleteTime: true, workspace: { select: { name: true } } } },
} as const;

type AlertSendCheck =
  | {
      ok: true;
      alert: import("@traceroot/core").Prisma.AlertGetPayload<{ select: typeof sendSelect }>;
      receipts: { slack: boolean; email: boolean };
    }
  | { ok: false; outcome: AlertNotifyOutcome; delivered: boolean };

function blocked(
  payload: AlertNotificationJob,
  status: AlertNotifyStatus,
  reason: string,
  notAfter?: Date,
  delivered = false,
): AlertSendCheck {
  const { alertId, severity } = payload;
  return {
    ok: false,
    delivered,
    outcome: { alertId, status, severity, error: reason, at: new Date(), notAfter },
  };
}

/**
 * The emission this job carries is the current one exactly when the rule still
 * reads as that emission left it: every emission stamps `alertedAt` with the
 * boundary it evaluated, which is what the compensation matches on too.
 *
 * One move leaves the row on a page's stamp under another severity: a window that
 * reads NO_DATA (an empty window under HOLD or NOTIFY) moves a rule whose ALERT page
 * is outstanding to NO_DATA and carries the page's `alertedAt` across the gap,
 * emitting nothing. The state machine still holds that page as outstanding, so later
 * breaching readings stay quiet unless renotify comes due, and the breach waits on
 * this job: with renotify off, dropping it leaves the breach unannounced for as long
 * as it lasts.
 */
function isCurrentEmission(
  alert: { severity: string; alertedAt: Date | null },
  payload: AlertNotificationJob,
  emission: AlertEmissionClaim,
): boolean {
  if (alert.alertedAt?.getTime() !== emission.evaluatedAt) return false;
  return (
    alert.severity === payload.severity ||
    (payload.severity === "ALERT" && alert.severity === "NO_DATA")
  );
}

/**
 * Both ways a job can arrive too late, in the one read it already made. A rule the
 * owner paused or deleted while this job waited out a backoff must not page, and its
 * state is not rolled back either: pausing is itself a thing that happened to the
 * alert, and a deleted rule has nothing left to re-emit.
 *
 * Nor may a job send for an emission a later evaluation has replaced. Attempts run
 * out to half an hour, so a recovery still retrying while the breach returns would
 * otherwise leave "recovered" as the channel's last word on a rule in ALERT. That is
 * also what makes the kill switch safe to cycle: the queue has no TTL, so a restart
 * replays jobs against windows hours old. Nothing is rolled back here either — the
 * state belongs to the emission that replaced this one.
 */
async function checkAlertStillSendable(payload: AlertNotificationJob): Promise<AlertSendCheck> {
  const alert = await prisma.alert.findUnique({
    where: { id: payload.alertId },
    select: sendSelect,
  });
  if (alert === null) return blocked(payload, "FAILED", "alert-deleted");
  const stamp = payload.emission?.evaluatedAt;
  const receipts = {
    slack: stamp !== undefined && alert.slackDeliveredEmissionAt?.getTime() === stamp,
    email: stamp !== undefined && alert.emailDeliveredEmissionAt?.getTime() === stamp,
  };
  const delivered = receipts.slack || receipts.email;
  if (alert.status !== ACTIVE)
    return blocked(payload, "FAILED", "alert-paused", undefined, delivered);

  // A job enqueued before the claim travelled cannot be placed against the row, so
  // it is delivered on the same terms it was queued under.
  const { emission } = payload;
  if (emission !== undefined && !isCurrentEmission(alert, payload, emission)) {
    return blocked(payload, "SUPERSEDED", "superseded", new Date(emission.evaluatedAt));
  }
  if (alert.project?.deleteTime)
    return blocked(payload, "FAILED", "project-missing", undefined, delivered);
  return { ok: true, alert, receipts };
}

// Errors Slack recovers from itself. Any other is config or payload: retrying changes nothing.
const TRANSIENT_PLATFORM_ERRORS = new Set([
  "ratelimited",
  "rate_limited",
  "internal_error",
  "service_unavailable",
  "fatal_error",
  "request_timeout",
]);

const RATE_LIMITED_CODE = "slack_webapi_rate_limited";

interface SlackErrorShape {
  code?: unknown;
  statusCode?: unknown;
  data?: { error?: unknown };
}

export function isRetryableSlackError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const shape = error as SlackErrorShape;

  if (shape.code === RATE_LIMITED_CODE) return true;
  if (typeof shape.statusCode === "number") {
    if (shape.statusCode === 429 || shape.statusCode >= 500) return true;
    if (shape.statusCode >= 400) return false;
  }
  const platformError = shape.data?.error;
  if (typeof platformError === "string") return TRANSIENT_PLATFORM_ERRORS.has(platformError);

  // Network faults and anything unrecognized: retry rather than drop the alert.
  return true;
}

/**
 * A job that ends without a message leaves the rule recording a page nobody received, and
 * with renotify off that transition never comes round again — so the emitted severity is
 * rolled back and the next tick emits afresh. Only for a failure a later emission could
 * get past: retryable ones are rethrown while attempts remain, and the permanent ones
 * below are recorded rather than rolled back.
 */
async function revertEmission(payload: AlertNotificationJob, reason: string): Promise<boolean> {
  const { emission } = payload;
  if (emission === undefined) return false;

  try {
    return await revertAlertEmission(
      {
        alertId: payload.alertId,
        emittedSeverity: payload.severity,
        emittedAt: new Date(emission.evaluatedAt),
        priorState: {
          severity: emission.priorSeverity,
          severityChangedAt:
            emission.priorSeverityChangedAt === null
              ? null
              : new Date(emission.priorSeverityChangedAt),
          alertedAt: emission.priorAlertedAt === null ? null : new Date(emission.priorAlertedAt),
        },
      },
      payload.projectId,
      reason,
    );
  } catch (error) {
    logError(`state revert failed alert=${payload.alertId} project=${payload.projectId}`, error);
    return false;
  }
}

async function compensateNonDelivery(payload: AlertNotificationJob, reason: string): Promise<void> {
  const compensated = await revertEmission(payload, reason);
  const { emission } = payload;
  // A failed revert leaves the rule reading as paged, a different thing to tell the owner.
  await recordAlertNotifyOutcome({
    alertId: payload.alertId,
    status: compensated ? "COMPENSATED" : "FAILED",
    severity: payload.severity,
    error: reason,
    at: new Date(),
    // A failed revert means the row may be newer than this emission: never bury its record.
    notAfter: compensated || emission === undefined ? undefined : new Date(emission.evaluatedAt),
  });
}

/**
 * Delivery that no retry and no re-emission can get past: the rule's channel is
 * misconfigured, not failing. Rolling one of these back would restore exactly the
 * severity `shouldEmit` needs, so the next tick emits the same breach into the same
 * wall — a row write, a rollback and a job every minute, for as long as the breach
 * lasts, and never a page. A rule saved without Slack connected reaches this on its
 * first breach. So it is recorded the way `alert-paused` is: the outcome lands on
 * the row, the severity stays where the evaluation put it, and the owner reads a
 * rule in ALERT whose notification says which setting to go and fix. Fixing it is
 * then enough: the scheduler re-pages once the configuration is repaired.
 */
const PERMANENT_DELIVERY_FAILURES = new Set([
  ...SLACK_CONFIGURATION_FAILURES,
  "permanent-slack-error",
  "smtp-not-configured",
  "permanent-email-error",
]);

// Carries the plan it was refused for, so it is a prefix rather than a member.
const NO_ENTITLEMENT = "no-entitlement";

function isPermanentDeliveryFailure(reason: string): boolean {
  return PERMANENT_DELIVERY_FAILURES.has(reason) || reason.startsWith(NO_ENTITLEMENT);
}

/** The one place the two kinds of non-delivery are told apart. */
async function recordNonDelivery(payload: AlertNotificationJob, reason: string): Promise<void> {
  if (!isPermanentDeliveryFailure(reason)) {
    await compensateNonDelivery(payload, reason);
    return;
  }
  await recordAlertNotifyOutcome({
    alertId: payload.alertId,
    status: "FAILED",
    severity: payload.severity,
    error: reason,
    at: new Date(),
    emittedAt: payload.emission ? new Date(payload.emission.evaluatedAt) : undefined,
  });
}

function isPermanentEmailError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "responseCode" in error &&
    typeof error.responseCode === "number" &&
    error.responseCode >= 500
  );
}

async function sendMetricEmail(dispatch: () => Promise<boolean>) {
  try {
    return (await dispatch()) ? null : "smtp-not-configured";
  } catch (failure) {
    if (isPermanentEmailError(failure)) return "permanent-email-error";
    throw new Error("SMTP alert delivery failed", { cause: failure });
  }
}

type Channel = keyof AlertDeliveryTargets;
type Checkpoint = (
  remaining: AlertDeliveryTargets,
  delivered: boolean,
  failure?: AlertRouteFailure,
) => Promise<void>;
type SendResult = "sent" | "skipped" | { error: string } | { blocked: AlertNotifyOutcome };

/** A retry carries only destinations still outstanding. A failure in one transport
 * never prevents the other from getting its first attempt. */
async function sendToTargets(
  targets: AlertDeliveryTargets,
  delivered: boolean,
  send: (channel: Channel, target: string) => Promise<SendResult>,
  checkpoint?: Checkpoint,
  failure?: AlertRouteFailure,
) {
  const remaining = { ...targets };
  const failures: unknown[] = [];
  let blocked: AlertNotifyOutcome | undefined;
  for (const channel of ["slack", "email"] as const) {
    const target = targets[channel];
    if (target === undefined) continue;
    let result: SendResult;
    try {
      result = await send(channel, target);
    } catch (sendError) {
      failures.push(sendError);
      // A Slack retry stays bound to the channel resolved on the first send.
      if (channel === "slack" && targets.slack !== target) {
        remaining.slack = targets.slack;
        await checkpoint?.({ ...remaining }, delivered, failure);
      }
      continue;
    }
    if (result === "sent") delivered = true;
    else if (typeof result === "object") {
      if ("blocked" in result) blocked = result.blocked;
      else {
        failure = { channel, reason: result.error, target };
      }
    }
    delete remaining[channel];
    // Save progress before touching the sibling transport. Pass a copy because
    // BullMQ retains the object passed to updateData on the running job.
    if (delivered || Object.keys(remaining).length)
      await checkpoint?.({ ...remaining }, delivered, failure);
  }
  if (failures.length) throw failures[0];
  return { delivered, failure, blocked };
}

export async function sendAlertNotification(
  payload: AlertNotificationJob,
  checkpoint?: Checkpoint,
  waitingForClose = false,
): Promise<void> {
  const sendable = await checkAlertStillSendable(payload);
  if (!sendable.ok) {
    logInfo(`page skipped alert=${payload.alertId} reason=${sendable.outcome.error}`);
    if (!payload.delivered && !sendable.delivered) await recordAlertNotifyOutcome(sendable.outcome);
    return;
  }
  const targets = { ...(payload.targets ?? { slack: "" }) };
  // The job checkpoint may have been lost with its worker. These receipts
  // identify this exact emission, so later reminders still reach both routes.
  // Jobs queued before a failure carried its reason only identified the channel.
  const failure =
    payload.failure ??
    (payload.failedChannel && {
      channel: payload.failedChannel,
      reason: `permanent-${payload.failedChannel}-error`,
    });
  const { receipts } = sendable;
  const delivered = payload.delivered === true || receipts.slack || receipts.email;
  if (
    (receipts.slack && targets.slack !== undefined) ||
    (receipts.email && targets.email !== undefined)
  ) {
    if (receipts.slack) delete targets.slack;
    if (receipts.email) delete targets.email;
    if (payload.targets) await checkpoint?.({ ...targets }, true, failure);
  }
  if (payload.severity === "OK" && payload.targets !== undefined) {
    const seen = deliveredAlertTargets(sendable.alert);
    if (targets.email !== seen.email) delete targets.email;
    if (seen.slack === undefined) delete targets.slack;
    else if (targets.slack !== undefined) targets.slack = seen.slack;
  }
  const params = {
    ...payload,
    appBaseUrl: APP_BASE_URL,
    windowStart: new Date(payload.windowStart),
    windowEnd: new Date(payload.windowEnd),
    filters: payload.filters ?? [],
  };
  let deliveredAt: Date | undefined;
  const outcome = await sendToTargets(
    targets,
    delivered,
    async (channel, target) => {
      let receipt: Pick<AlertPageDelivery, "pageEmailRecipient" | "pageSlackChannelId">;
      if (channel === "email") {
        if (sendable.alert.emailRecipient !== target) return "skipped";
        const { project } = sendable.alert;
        const mail = metricAlertEmail({
          name: payload.name,
          severity: payload.severity,
          heading:
            payload.severity === "OK"
              ? "ALERT RECOVERED"
              : payload.severity === "NO_DATA"
                ? "NO DATA"
                : "ALERT TRIGGERED",
          detail: `${payload.aggregation} ${payload.measure} · last ${payload.window}`,
          context: `${project.workspace.name} / ${project.name}`,
          description: describeAlertOutcome(params, true),
          url: alertUrl(APP_BASE_URL, payload.projectId, payload.alertId),
        });
        // Rendering may yield while the rule changes. Recheck the emission,
        // receipt and destination immediately before handing the mail to SMTP.
        const dispatch = await prepareSmtpEmail({ to: [target], ...mail });
        const live = await checkAlertStillSendable(payload);
        if (!live.ok) return { blocked: live.outcome };
        if (live.receipts.email) return "sent";
        if (live.alert.emailRecipient !== target) return "skipped";
        const error = await sendMetricEmail(dispatch);
        if (error) return { error };
        receipt = { pageEmailRecipient: target };
      } else {
        if (sendable.alert.slackEnabled === false) return "skipped";
        const resolution = await resolveAlertChannel(payload.projectId);
        if (!resolution.ok) return { error: resolution.reason };
        const { channelId, encryptedBotToken } = resolution.target;
        if (target && channelId !== target) return "skipped";
        targets.slack = channelId;
        let botToken: string;
        try {
          botToken = decryptKey(encryptedBotToken);
        } catch {
          return { error: "bot-token-undecryptable" };
        }
        const message = buildAlertBlocks(params);
        const live = await checkAlertStillSendable(payload);
        if (!live.ok) return { blocked: live.outcome };
        if (live.receipts.slack) return "sent";
        if (live.alert.slackEnabled === false) return "skipped";
        try {
          await createSlackClient(botToken).chat.postMessage({
            channel: channelId,
            attachments: [{ color: message.color, blocks: message.blocks }] as SlackAttachments,
            text: message.text,
            unfurl_links: false,
            unfurl_media: false,
          });
        } catch (failure) {
          if (isRetryableSlackError(failure)) throw failure;
          return { error: "permanent-slack-error" };
        }
        logInfo(
          `slack sent alert=${payload.alertId} project=${payload.projectId} severity=${payload.severity} channel=${channelId}`,
        );
        receipt = { pageSlackChannelId: channelId };
      }
      deliveredAt = new Date();
      await recordPageDelivery(payload, deliveredAt, receipt);
      return "sent";
    },
    payload.targets ? checkpoint : undefined,
    failure,
  );

  if (outcome.delivered) {
    await recordAlertNotifyOutcome({
      alertId: payload.alertId,
      severity: payload.severity,
      status: "DELIVERED",
      pendingEmail: outcome.failure?.channel === "email" ? outcome.failure.target : undefined,
      error:
        outcome.failure?.reason === "smtp-not-configured"
          ? ALERT_PARTIAL_SMTP_NOT_CONFIGURED
          : outcome.failure
            ? `partial-${outcome.failure.channel}-failed`
            : null,
      at: deliveredAt ?? new Date(),
      emittedAt: payload.emission ? new Date(payload.emission.evaluatedAt) : undefined,
    });
  } else if (waitingForClose) {
    // A destination still waiting on its own close can deliver this page on a retry.
    return;
  } else if (outcome.blocked) {
    logInfo(`page skipped alert=${payload.alertId} reason=${outcome.blocked.error} at=send`);
    await recordAlertNotifyOutcome(outcome.blocked);
  } else if (outcome.failure) {
    await recordNonDelivery(payload, outcome.failure.reason);
  } else if (payload.severity !== "OK" && payload.emission) {
    // Every selected destination was removed before it accepted the page. Re-evaluate
    // against the replacement destinations even when periodic renotification is off.
    await compensateNonDelivery(payload, "destinations-changed");
  }
}
/**
 * Whether the channel has seen the breach the rule is in: a delivered page starts it,
 * a delivered recovery ends it. A job queued before the emission claim existed cannot
 * be placed against the row, so it records neither, and costs at most the close of a
 * page that old.
 */
async function recordPageDelivery(
  payload: AlertNotificationJob,
  at: Date,
  receipt: Pick<AlertPageDelivery, "pageEmailRecipient" | "pageSlackChannelId">,
): Promise<void> {
  const { emission } = payload;
  if (emission === undefined) return;
  const delivery = {
    ...receipt,
    alertId: payload.alertId,
    emittedAt: new Date(emission.evaluatedAt),
    at,
  };
  if (payload.severity === "OK") {
    await clearAlertPageDelivered(delivery);
  } else if (payload.severity === "ALERT" || payload.severity === "NO_DATA") {
    await recordAlertPageDelivered(delivery);
  }
}

/**
 * A close whose attempts ran out goes back on the rule for a later tick to send, with
 * one more cycle counted against it. Past `ALERT_CLOSE_MAX_RESENDS` it is dropped: a
 * channel that has refused it this long is not one another half hour will open, and
 * without the cap the close is re-queued for as long as the outage and the rule last.
 * Guarded: the caller is already on a path that failed, and the worst a lost restore
 * costs is the unclosed page this job existed to close.
 */
async function restoreClose(job: AlertCloseJob, reason: string): Promise<void> {
  const tag = `alert=${job.alertId} project=${job.projectId} reason=${reason}`;
  const resends = (job.resends ?? 0) + 1;
  if (resends > ALERT_CLOSE_MAX_RESENDS) {
    logError(`close given up on after ${ALERT_CLOSE_MAX_RESENDS} resends ${tag}`);
    return;
  }
  try {
    const restored = await restoreAlertPendingClose(job.alertId, {
      reason: job.reason,
      actorUserId: job.actorUserId,
      at: job.at,
      resends,
      ...(job.targets ? { targets: job.targets } : {}),
    });
    logInfo(
      restored
        ? `close put back for a later tick ${tag}`
        : `close not put back, the alert is gone or carries a newer one ${tag}`,
    );
  } catch (error) {
    logError(`close restore failed ${tag}`, error);
  }
}

/**
 * Display name of whoever edited or resumed the rule. Null for a deleted account and
 * for one with no name set: the app falls back to the email there, but a Slack
 * channel is read by people with no access to the project, so the message goes out
 * unattributed rather than carry an address.
 */
async function resolveActor(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true },
  });
  // || not ??: an empty-string name is no name.
  return user?.name || null;
}

/** Check the last authorized route when a queued close outlives its rule. */
async function deletedClose(job: AlertCloseJob, channel: Channel, target: string) {
  const project = await prisma.project.findUnique({
    where: { id: job.projectId },
    select: { deleteTime: true },
  });
  if (!project || project.deleteTime) return null;
  const deletion = await prisma.auditLog.findFirst({
    where: {
      projectId: job.projectId,
      resourceId: job.alertId,
      resourceType: "alert",
      operation: "delete_alert",
    },
    select: { summary: true, actorUserId: true },
  });
  if (!deletion) throw new Error("Alert deletion not confirmed");
  const { summary } = deletion;
  if (typeof summary !== "object" || summary === null || Array.isArray(summary)) return null;
  if (channel === "email") {
    if (summary.emailRoute !== deletedAlertEmailFingerprint(job.alertId, target)) return null;
  } else if (summary.slackEnabled !== true) {
    // Before per-rule routing, Slack was the only destination and audits had no flag.
    if (summary.slackEnabled === undefined && !job.targets) return job;
    return null;
  }
  return { reason: "deleted" as const, actorUserId: deletion.actorUserId };
}

async function prepareCloseEmail(job: AlertCloseJob, target: string) {
  const mail = metricAlertClosedEmail({
    ...job,
    appBaseUrl: APP_BASE_URL,
    actor: await resolveActor(job.actorUserId),
  });
  return prepareSmtpEmail({ to: [target], ...mail });
}

/**
 * Posts the close of a page an edit or a resume discarded. It leaves the rule's
 * `lastNotify*` columns alone: they report on the page the rule stands on, which the
 * scheduler reads to decide a redelivery, and a close is about the page before it.
 *
 * The rule's status is not consulted. Pausing stops a rule from paging; it does not
 * make the page it already sent any less discarded, and a close held for the resume
 * leaves the channel reading an alert nobody is evaluating. Nor is whether the rule
 * still exists: a close an edit queued is the only close its page gets when the rule
 * is deleted before the job runs, since the take already cleared the marker the
 * delete reads to decide on a close of its own. A channel no retry can reach drops the
 * close, since the page it would close cannot have been delivered through that channel
 * either; a failure a retry may get past is rethrown, and the caller puts the close
 * back once the job's attempts run out.
 */
export async function sendAlertClose(job: AlertCloseJob, checkpoint?: Checkpoint): Promise<void> {
  const targets = job.targets ?? { slack: "" };
  await sendToTargets(
    targets,
    false,
    async (channel, target) => {
      let dispatch = channel === "email" ? await prepareCloseEmail(job, target) : undefined;
      const current = await prisma.alert.findUnique({
        where: { id: job.alertId },
        select: {
          slackEnabled: true,
          emailRecipient: true,
          project: { select: { deleteTime: true } },
        },
      });
      const close = current ? job : await deletedClose(job, channel, target);
      if (!close) return "skipped";
      if (dispatch) {
        if (current && (current.emailRecipient !== target || current.project.deleteTime))
          return "skipped";
        if (!current) {
          // A deletion changes the actor and the link. Discard the original
          // close and verify the deleted route again after rebuilding it.
          dispatch = await prepareCloseEmail({ ...job, ...close }, target);
          if (!(await deletedClose(job, "email", target))) return "skipped";
        }
        const error = await sendMetricEmail(dispatch);
        if (error) {
          logInfo(`email close skipped alert=${job.alertId} reason=${error}`);
          return { error };
        }
      } else {
        if (current?.slackEnabled === false) return "skipped";
        await sendSlackClose(
          { ...job, reason: close.reason, actorUserId: close.actorUserId },
          target,
        );
      }
      return "sent";
    },
    job.targets ? checkpoint : undefined,
  );
}

async function sendSlackClose(job: AlertCloseJob, expectedChannel: string): Promise<void> {
  const tag = `alert=${job.alertId} project=${job.projectId} close=${job.reason}`;

  const resolution = await resolveAlertChannel(job.projectId);
  if (!resolution.ok) {
    logInfo(`slack skip ${tag} reason=${resolution.reason}`);
    return;
  }

  if (expectedChannel && expectedChannel !== resolution.target.channelId) return;
  let botToken: string;
  try {
    botToken = decryptKey(resolution.target.encryptedBotToken);
  } catch (error) {
    logError(`slack skip ${tag} reason=bot-token-undecryptable`, error);
    return;
  }

  const message = buildAlertClosedBlocks({
    appBaseUrl: APP_BASE_URL,
    projectId: job.projectId,
    alertId: job.alertId,
    name: job.name,
    reason: job.reason,
    actor: await resolveActor(job.actorUserId),
  });

  try {
    await createSlackClient(botToken).chat.postMessage({
      channel: resolution.target.channelId,
      attachments: [{ color: message.color, blocks: message.blocks }] as SlackAttachments,
      text: message.text,
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    if (!isRetryableSlackError(error)) {
      logError(`slack dropped ${tag} reason=permanent-slack-error`, error);
      return;
    }
    throw error;
  }

  logInfo(`slack sent ${tag} channel=${resolution.target.channelId}`);
}

/** The close a page job carries, as the job it would have been if sent alone. */
function carriedClose(page: AlertNotificationJob): AlertCloseJob | null {
  const { closeFirst } = page;
  if (closeFirst === undefined) return null;
  return {
    kind: "close",
    alertId: page.alertId,
    projectId: page.projectId,
    name: page.name,
    ...closeFirst,
  };
}

// Retain progress in this worker when Redis temporarily rejects the checkpoint.
// On another worker, a page can also recover progress from its emission receipts.
const unpersisted = new Map<string, AlertQueueJob>();
type AlertJob = Pick<Job<AlertQueueJob>, "data" | "updateData" | "id">;

export async function processAlertJob(job: AlertJob) {
  const data = (job.id && unpersisted.get(job.id)) || job.data;
  const save = async (next: AlertQueueJob) => {
    try {
      await job.updateData(next);
      if (job.id) unpersisted.delete(job.id);
    } catch (error) {
      if (job.id) unpersisted.set(job.id, next);
      logError(`delivery checkpoint failed alert=${next.alertId}`, error);
    }
  };

  if (isAlertCloseJob(data)) {
    await sendAlertClose(data, (targets) => save({ ...data, targets }));
  } else {
    const close = carriedClose(data);
    const { closeFirst, ...page } = data;
    let pendingClose = closeFirst;
    let closeFailure: unknown;
    if (close && closeFirst) {
      try {
        await sendAlertClose(close, async (targets) => {
          pendingClose = { ...closeFirst, targets };
          await save({ ...page, closeFirst: pendingClose });
        });
        pendingClose = undefined;
        await save(page);
      } catch (error) {
        // Jobs queued before per-channel routing only have Slack.
        if (!page.targets) throw error;
        closeFailure = error;
      }
    }

    // Preserve close-before-page ordering independently on each destination.
    // A close still retrying on SMTP must not hold back a fresh Slack page.
    const ready = page.targets && { ...page.targets };
    const waiting: AlertDeliveryTargets = {};
    if (pendingClose && ready) {
      const pending = pendingClose.targets ?? { slack: "" };
      for (const channel of ["slack", "email"] as const) {
        if (pending[channel] === undefined || ready[channel] === undefined) continue;
        waiting[channel] = ready[channel];
        delete ready[channel];
      }
    }
    if (!pendingClose || (ready && Object.keys(ready).length)) {
      await sendAlertNotification(
        { ...page, targets: ready },
        async (targets, delivered, failure) => {
          const remaining = { ...waiting, ...targets };
          await save({
            ...page,
            targets: remaining,
            delivered,
            failedChannel: failure?.channel,
            failure,
            ...(pendingClose && { closeFirst: pendingClose }),
          });
          if (delivered && Object.keys(remaining).length)
            await recordAlertNotifyOutcome({
              alertId: page.alertId,
              status: "DELIVERED",
              severity: page.severity,
              error: null,
              at: new Date(),
              emittedAt: page.emission ? new Date(page.emission.evaluatedAt) : undefined,
            });
        },
        Object.keys(waiting).length > 0,
      );
    }
    if (pendingClose) throw closeFailure;
  }
  if (job.id) unpersisted.delete(job.id);
}

export function startAlertNotificationWorker(): Worker<AlertQueueJob> {
  const worker = new Worker<AlertQueueJob>(
    ALERT_NOTIFICATION_QUEUE,
    async (job) => processAlertJob(job),
    {
      connection: createRedisConnection(),
      concurrency: 5,
      settings: { backoffStrategy: (attemptsMade) => alertNotificationBackoff(attemptsMade) },
    },
  );

  worker.on("failed", (job, err) => {
    logError(
      `alert notification job ${job?.id} failed (attempt ${job?.attemptsMade ?? 0}): ${err.message}`,
    );

    // The job's own budget, not the current constant: an older job is exhausted at its own.
    const attempts = job?.opts?.attempts ?? 1;
    const isExhausted = (job?.attemptsMade ?? 0) >= attempts;
    if (!isExhausted || job?.data === undefined) return;
    const data = (job.id && unpersisted.get(job.id)) || job.data;
    if (job.id) unpersisted.delete(job.id);
    if (isAlertCloseJob(data)) {
      void restoreClose(data, RETRIES_EXHAUSTED);
      return;
    }
    const close = carriedClose(data);
    if (close !== null) void restoreClose(close, RETRIES_EXHAUSTED);
    if (data.delivered) {
      if (data.targets && !Object.keys(data.targets).length) return;
      const failed = data.targets?.email !== undefined ? "email" : "slack";
      void recordAlertNotifyOutcome({
        alertId: data.alertId,
        status: "DELIVERED",
        severity: data.severity,
        error: `partial-${failed}-failed`,
        at: new Date(),
        emittedAt: data.emission ? new Date(data.emission.evaluatedAt) : undefined,
      });
    } else {
      void recordNonDelivery(data, RETRIES_EXHAUSTED);
    }
  });

  return worker;
}
