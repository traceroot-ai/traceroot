import {
  ALERT_WINDOWS,
  Prisma,
  hasOutstandingAlertPage,
  parseAlertPendingClose,
  prisma,
  type AlertPendingClose,
  type AlertSeverity,
  type AlertStatus,
} from "@traceroot/core";
import { logError, logInfo } from "./log.js";
import { parseAlertRule, type AlertRowLike, type AlertRule } from "./rule.js";
import type { AlertRuntimeState } from "./severity-state-machine.js";
import { alertNextRunAt, type AlertTick } from "./tick.js";

const ACTIVE: AlertStatus = "ACTIVE";
const PARKED: AlertStatus = "PARKED";
const FAILED: AlertNotifyStatus = "FAILED";

/**
 * Per tick. The claim deals its cap across projects depth-first, so a project's
 * backlog can only ever take its share of a slice, never the whole one; leftovers
 * lead the next tick.
 */
export const ALERT_CLAIM_LIMIT = 500;

export interface ClaimedAlert {
  readonly rule: AlertRule;
  /** The `lastClaimedAt` this tick wrote; the write-back CAS matches on it. */
  readonly claimStamp: Date;
  /**
   * Whether the rule carried a close marker in the row this claim read. Read by the
   * claim itself rather than beside it, so the tick that evaluates a rule knows of
   * its close from the same snapshot it evaluates from: read apart, an edit landing
   * between the two reads has its new page sent ahead of the close it owes.
   */
  readonly hasPendingClose: boolean;
}

/** Says what the owner can do about it: nothing else on the row will. */
const UNEVALUABLE_RULE_ERROR =
  "this rule's saved settings cannot be evaluated by the running build, so it will not fire; " +
  "open it and save it again to correct them";

/**
 * These columns are `timestamp without time zone` holding UTC, so binding the
 * instant as text and casting reads it back as that same wall clock whatever the
 * session's `TimeZone` is set to.
 */
function utc(instant: Date): Prisma.Sql {
  return Prisma.sql`${instant.toISOString()}::timestamp`;
}

/** Anything `ALERT_WINDOWS` does not hold; they all take the same fallback cadence. */
const UNREADABLE_WINDOW = "";

/**
 * The re-arm per window token, as whole instants rather than arithmetic in SQL.
 * `tick.boundary` is fixed for the tick and the token set is small, so the cadence
 * stays defined once in `alertNextRunAt` and the statement only picks between its
 * answers. `ELSE` is the unreadable-window fallback, which keeps the tick's cadence.
 */
function nextRunAtCase(tick: AlertTick): Prisma.Sql {
  const branches = Object.keys(ALERT_WINDOWS).map(
    (window) => Prisma.sql`WHEN ${window} THEN ${utc(alertNextRunAt(tick, window))}`,
  );
  return Prisma.sql`CASE "window" ${Prisma.join(branches, " ")} ELSE ${utc(
    alertNextRunAt(tick, UNREADABLE_WINDOW),
  )} END`;
}

/**
 * Select, claim and read back the batch in one statement, because the claim is one
 * write per due rule and a full tick is 500 of them: as a scan, a `findMany` and a
 * CAS per row that was 500 round-trips a minute against the pool the detector
 * consumers share.
 *
 * The selection is fair by construction. `due` numbers every due rule per project,
 * and `picked` takes the cap depth-first across projects, so one project's backlog
 * can occupy at most its share of the slice; a single globally-ordered read let a
 * project with a large due set push every other project's rules past the cap.
 *
 * Within a project, never-claimed rules (`nextRunAt` null, "due immediately")
 * sort after rules that were actually due: a burst of new rules waits its turn
 * instead of preempting the schedule.
 *
 * `FOR UPDATE SKIP LOCKED` replaces the per-row CAS on `lastClaimedAt` as the mutex,
 * and it has to sit in its own scan because a locking clause cannot share a query
 * level with a window function. `MATERIALIZED` so the lock is taken once, over the
 * chosen set, rather than folded back into the `UPDATE`.
 *
 * `locked` repeats the `due` predicate rather than trusting `picked`'s membership:
 * `picked` was read from a snapshot taken at the *start* of this statement, and
 * SKIP LOCKED alone only excludes a row a concurrent tick is still holding, not one
 * a concurrent tick already claimed and committed before this statement reached its
 * own lock. Postgres re-evaluates a `FOR UPDATE` query's own WHERE clause against the
 * row's latest committed version before granting the lock (`READ COMMITTED`'s
 * `EvalPlanQual`) — so restating the predicate here, on the exact scan doing the
 * locking, is what makes a row an intervening commit already re-armed drop out,
 * rather than being claimed a second time on top of it. Losing that race costs a
 * tick fewer than the budget, same as losing the old CAS did.
 *
 * `"window"` and `"view"` are quoted because both are reserved words.
 */
function claimStatement(tick: AlertTick): Prisma.Sql {
  return Prisma.sql`
    WITH due AS (
      SELECT
        a.id,
        a.next_run_at,
        a.create_time,
        row_number() OVER (
          PARTITION BY a.project_id
          ORDER BY a.next_run_at ASC NULLS LAST, a.create_time ASC
        ) AS depth
      FROM alerts a
      -- Deletion is soft, so no cascade fires: without this a deleted project keeps paging.
      JOIN projects p ON p.id = a.project_id AND p.delete_time IS NULL
      WHERE a.status = ${ACTIVE}
        AND (a.next_run_at IS NULL OR a.next_run_at <= ${utc(tick.now)})
    ),
    picked AS (
      SELECT id FROM due
      ORDER BY depth ASC, next_run_at ASC NULLS LAST, create_time ASC
      LIMIT ${ALERT_CLAIM_LIMIT}
    ),
    locked AS MATERIALIZED (
      SELECT id FROM alerts
      WHERE id IN (SELECT id FROM picked)
        AND status = ${ACTIVE}
        AND (next_run_at IS NULL OR next_run_at <= ${utc(tick.now)})
      FOR UPDATE SKIP LOCKED
    )
    UPDATE alerts SET
      last_claimed_at = ${utc(tick.now)},
      next_run_at = ${nextRunAtCase(tick)}
    WHERE id IN (SELECT id FROM locked)
    RETURNING
      id,
      project_id AS "projectId",
      name,
      email_recipient AS "emailRecipient",
      slack_enabled AS "slackEnabled",
      "view",
      measure,
      aggregation,
      filters,
      "window",
      threshold_operator AS "thresholdOperator",
      threshold,
      renotify,
      no_data_mode AS "noDataMode",
      severity,
      severity_changed_at AS "severityChangedAt",
      alerted_at AS "alertedAt",
      last_notify_status AS "lastNotifyStatus",
      last_notify_error AS "lastNotifyError",
      last_notify_at AS "lastNotifyAt",
      last_notify_severity AS "lastNotifySeverity",
      pending_close IS NOT NULL AS "hasPendingClose",
      CASE WHEN last_notify_status = ${FAILED} OR last_notify_error = 'partial-slack-failed' THEN (
        SELECT s.update_time
        FROM projects sp
        JOIN slack_integrations s ON s.workspace_id = sp.workspace_id
        WHERE sp.id = alerts.project_id
      ) END AS "slackUpdatedAt"
  `;
}

/**
 * The reason alone, for when the park itself could not be written. One write for
 * the whole set, under the same CAS: every unevaluable row carries the same reason
 * under the same claim stamp, so there is nothing per-row to say.
 */
async function recordUnevaluable(ids: readonly string[], tick: AlertTick): Promise<void> {
  try {
    const { count } = await prisma.alert.updateMany({
      where: { id: { in: [...ids] }, status: ACTIVE, lastClaimedAt: tick.now },
      data: { lastError: UNEVALUABLE_RULE_ERROR, lastErrorAt: new Date() },
    });
    if (count !== ids.length) logInfo(`stale claims discarded count=${ids.length - count}`);
  } catch (error) {
    // The batch's good claims must not be lost to a failed bookkeeping write.
    logError(`error record failed alerts=${ids.length}`, error);
  }
}

/**
 * Stops the whole unevaluable set, for the failure no retry can clear: the stored
 * spec itself is one this build cannot read. No later tick can read what this one
 * could not, so the rows are parked rather than re-read and discarded every cadence.
 * The reason travels with the park: parked without one is a rule that stopped for no
 * stated cause.
 *
 * One write for the set, under the same CAS as the plain failure record, so a rule a
 * later tick re-claimed, or one the owner paused mid-evaluation, is not this tick's
 * to park. `nextRunAt` is left where the claim put it, so an edit that re-arms the
 * rule finds it due.
 */
async function parkUnevaluable(ids: readonly string[], tick: AlertTick): Promise<void> {
  try {
    const { count } = await prisma.alert.updateMany({
      where: { id: { in: [...ids] }, status: ACTIVE, lastClaimedAt: tick.now },
      data: { status: PARKED, lastError: UNEVALUABLE_RULE_ERROR, lastErrorAt: new Date() },
    });
    if (count !== ids.length) logInfo(`stale claims discarded count=${ids.length - count}`);
  } catch (error) {
    // A park that does not land must not read as a silent success: `nextRunAt` is
    // already advanced, so without this the rows stay ACTIVE with no recorded reason
    // and are retried, and discarded, every cadence with nothing to show for it.
    // Falls back to the reason alone, same as the evaluator's own park path does.
    logError(`park failed alerts=${ids.length}`, error);
    await recordUnevaluable(ids, tick);
  }
}

/** The claimed row: the rule's columns plus what the claim reads about the row itself. */
type ClaimedRow = AlertRowLike & { readonly hasPendingClose?: boolean };

export async function claimDueAlerts(tick: AlertTick): Promise<ClaimedAlert[]> {
  const claimed = await prisma.$queryRaw<ClaimedRow[]>(claimStatement(tick));

  // Claim before parse: an unevaluable row still needs `nextRunAt` advanced, or it
  // stays due. The statement above advances it off the raw `window` column for that
  // reason — the claim lands before anything has read the rule.
  const claims: ClaimedAlert[] = [];
  const unevaluable: string[] = [];
  for (const row of claimed) {
    const rule = parseAlertRule(row);
    if (rule === null) {
      logError(`unevaluable rule parked alert=${row.id} project=${row.projectId}`);
      unevaluable.push(row.id);
    } else {
      claims.push({ rule, claimStamp: tick.now, hasPendingClose: row.hasPendingClose === true });
    }
  }
  if (unevaluable.length > 0) await parkUnevaluable(unevaluable, tick);

  return claims;
}

export interface AlertCompletion {
  readonly startsPage?: boolean;
  readonly alertId: string;
  readonly claimStamp: Date;
  /**
   * The `alertedAt` the transition was decided from. Half of the CAS below, and
   * the half a compensation moves.
   */
  readonly previousAlertedAt: Date | null;
  readonly state: AlertRuntimeState;
  readonly evaluatedAt: Date;
  /** Omitting it is the claim that the run succeeded, which clears the last error. */
  readonly error?: AlertErrorRecord;
}

export interface AlertErrorRecord {
  readonly message: string;
  readonly at: Date;
}

export interface AlertFailureRecord {
  readonly alertId: string;
  readonly claimStamp: Date;
  readonly error: AlertErrorRecord;
}

/** What became of the last notification. Absent means none has been attempted. */
export const ALERT_NOTIFY_STATUSES = ["DELIVERED", "COMPENSATED", "FAILED", "SUPERSEDED"] as const;
export type AlertNotifyStatus = (typeof ALERT_NOTIFY_STATUSES)[number];

export interface AlertNotifyOutcome {
  /** Restrict a late partial-delivery report to its original emission. */
  readonly emittedAt?: Date;
  /** A late SMTP failure must not re-arm a replacement address. */
  readonly pendingEmail?: string;
  readonly alertId: string;
  readonly status: AlertNotifyStatus;
  /** What the attempt announced, which the rule's own severity may since have left. */
  readonly severity: AlertSeverity;
  readonly error: string | null;
  readonly at: Date;
  /**
   * Only record if nothing has been recorded since this instant. Set by an outcome
   * that reports on an emission the rule has already replaced: those settle out of
   * order, and a page that did deliver must not be made to read as undelivered by a
   * straggler behind it.
   */
  readonly notAfter?: Date;
}

/** These errors can carry a whole serialized body, and this text is read in a table cell. */
const ERROR_TEXT_MAX = 500;

function truncate(message: string): string {
  return message.length <= ERROR_TEXT_MAX ? message : `${message.slice(0, ERROR_TEXT_MAX - 3)}...`;
}

/**
 * The CAS checks the claim token and ACTIVE together, so a rule re-claimed or paused
 * mid-evaluation takes no write rather than a stale severity. False means "do not notify".
 *
 * `alertedAt` joins them because the claim token does not see a compensation:
 * `revertAlertEmissionState` deliberately leaves the token alone, so a rollback that
 * lands while this tick is at the evaluator would otherwise be overwritten by a
 * transition decided from the state it just retracted — and with renotify off that
 * breach is then never announced at all. It is `alertedAt` and not the severity
 * because a renotify emission and its rollback move only this field, and because it
 * is read from the row rather than parsed, so a severity string this build cannot
 * read cannot wedge the rule.
 */
export async function completeAlertEvaluation(completion: AlertCompletion): Promise<boolean> {
  const { count } = await prisma.alert.updateMany({
    where: {
      id: completion.alertId,
      status: ACTIVE,
      lastClaimedAt: completion.claimStamp,
      alertedAt: completion.previousAlertedAt,
    },
    data: {
      ...(completion.startsPage
        ? { pageDeliveredAt: null, pageEmailRecipient: null, pageSlackChannelId: null }
        : {}),
      severity: completion.state.severity,
      severityChangedAt: completion.state.severityChangedAt,
      alertedAt: completion.state.alertedAt,
      lastEvaluatedAt: completion.evaluatedAt,
      lastError: completion.error === undefined ? null : truncate(completion.error.message),
      lastErrorAt: completion.error?.at ?? null,
    },
  });
  return count === 1;
}

/**
 * Under the completion's CAS, so a rule a later tick re-claimed keeps that tick's result.
 * `lastEvaluatedAt` is deliberately left alone: a failed run is not an evaluation.
 */
export async function recordAlertEvaluationFailure(failure: AlertFailureRecord): Promise<boolean> {
  const { count } = await prisma.alert.updateMany({
    where: { id: failure.alertId, status: ACTIVE, lastClaimedAt: failure.claimStamp },
    data: { lastError: truncate(failure.error.message), lastErrorAt: failure.error.at },
  });
  return count === 1;
}

/**
 * Records the failure and stops the rule, for the failures no retry can clear:
 * the stored spec itself is one this build cannot evaluate. Same CAS as the
 * plain failure record — a rule a later tick re-claimed, or one the owner
 * paused mid-evaluation, is not this tick's to park — and `nextRunAt` is left
 * where the claim put it, so an edit that re-arms the rule finds it due.
 */
export async function parkAlertRule(failure: AlertFailureRecord): Promise<boolean> {
  const { count } = await prisma.alert.updateMany({
    where: { id: failure.alertId, status: ACTIVE, lastClaimedAt: failure.claimStamp },
    data: {
      status: PARKED,
      lastError: truncate(failure.error.message),
      lastErrorAt: failure.error.at,
    },
  });
  return count === 1;
}

export interface AlertEmissionRevert {
  readonly alertId: string;
  readonly emittedSeverity: AlertSeverity;
  /** The `alertedAt` the emission wrote, which the CAS matches on. */
  readonly emittedAt: Date;
  readonly priorState: AlertRuntimeState;
  readonly error: AlertErrorRecord;
}

function withoutEmissionReceipt(emittedAt: Date): Prisma.AlertWhereInput {
  return {
    AND: [
      {
        OR: [{ slackDeliveredEmissionAt: null }, { slackDeliveredEmissionAt: { not: emittedAt } }],
      },
      {
        OR: [{ emailDeliveredEmissionAt: null }, { emailDeliveredEmissionAt: { not: emittedAt } }],
      },
    ],
  };
}

/**
 * The CAS is the pair of fields the emission moved, not the claim token: every tick
 * re-claims every ACTIVE rule, so that token goes stale within the minute while
 * delivery retries for half an hour. `lastEvaluatedAt` is left where the later ticks
 * put it — those runs happened.
 *
 * An ALERT page can also be taken back from the gap that carries it. A window that
 * reads NO_DATA moves the rule there and keeps the page's `alertedAt`, so the row
 * still holds this page open under a severity the emission did not write. The gap
 * stays, as the evaluations since read it, and is left as if it had followed the
 * prior state directly: holding open only a page that state already had.
 */
export async function revertAlertEmissionState(revert: AlertEmissionRevert): Promise<boolean> {
  const emitted = {
    id: revert.alertId,
    status: ACTIVE,
    alertedAt: revert.emittedAt,
    // A queue acknowledgement can be lost after a consumer already delivered.
    ...withoutEmissionReceipt(revert.emittedAt),
  };
  const error = { lastError: truncate(revert.error.message), lastErrorAt: revert.error.at };
  const { count } = await prisma.alert.updateMany({
    where: { ...emitted, severity: revert.emittedSeverity },
    data: {
      severity: revert.priorState.severity,
      severityChangedAt: revert.priorState.severityChangedAt,
      alertedAt: revert.priorState.alertedAt,
      ...error,
    },
  });
  if (count === 1 || revert.emittedSeverity !== "ALERT") return count === 1;
  // As the state machine carries a gap: a page the prior state held open stays open
  // and any other stamp is dropped. Kept, an earlier recovery's stamp would read as an
  // open page nobody received. A gap the prior state was already in goes on from its
  // own start.
  const prior = revert.priorState;
  const carried = await prisma.alert.updateMany({
    where: { ...emitted, severity: "NO_DATA" },
    data: {
      alertedAt: hasOutstandingAlertPage(prior) ? prior.alertedAt : null,
      ...(prior.severity === "NO_DATA" && { severityChangedAt: prior.severityChangedAt }),
      ...error,
    },
  });
  return carried.count === 1;
}

/**
 * No CAS: delivery is a fact about the message, not about who holds the claim. It never
 * throws either — a rejected bookkeeping write on the sent path would page the user twice.
 */
export async function recordAlertNotifyOutcome(outcome: AlertNotifyOutcome): Promise<void> {
  try {
    const { count } = await prisma.alert.updateMany({
      where: {
        id: outcome.alertId,
        ...(outcome.emittedAt ? { alertedAt: outcome.emittedAt } : {}),
        ...(outcome.pendingEmail ? { emailRecipient: outcome.pendingEmail } : {}),
        ...(outcome.notAfter === undefined
          ? {}
          : { OR: [{ lastNotifyAt: null }, { lastNotifyAt: { lt: outcome.notAfter } }] }),
      },
      data: {
        lastNotifyStatus: outcome.status,
        lastNotifyError: outcome.error === null ? null : truncate(outcome.error),
        lastNotifyAt: outcome.at,
        lastNotifySeverity: outcome.severity,
      },
    });
    // Either the rule is gone, or a newer notification already reported: do not
    // let a no-op look like a landed write.
    if (count === 0) {
      logInfo(`notify outcome not recorded alert=${outcome.alertId} status=${outcome.status}`);
    }
  } catch (error) {
    logError(
      `notify outcome write failed alert=${outcome.alertId} status=${outcome.status}`,
      error,
    );
  }
}

/** A delivered emission, placed against the row by the `alertedAt` it stamped. */
export interface AlertPageDelivery {
  readonly pageEmailRecipient?: string;
  readonly pageSlackChannelId?: string;
  readonly alertId: string;
  /** The emission's `evaluatedAt`, which is also the `alertedAt` it wrote. */
  readonly emittedAt: Date;
  readonly at: Date;
}

function emissionReceipt(delivery: AlertPageDelivery) {
  return {
    emailDeliveredEmissionAt:
      delivery.pageEmailRecipient === undefined ? undefined : delivery.emittedAt,
    slackDeliveredEmissionAt:
      delivery.pageSlackChannelId === undefined ? undefined : delivery.emittedAt,
  };
}

/**
 * Marks the current breach as seen by the channel, after Slack accepted its page. The
 * close an edit or a resume leaves is gated on this. Never throws, for the same reason
 * the notify outcome does not.
 *
 * Only while the row still carries this emission's `alertedAt`, so a page that settles
 * after the rule moved on, was reset by an edit or resume, or was deleted writes
 * nothing. `alertedAt` alone places it: every emission stamps the boundary it evaluated,
 * a reset nulls it and a rollback restores an earlier one. The severity is left out on
 * purpose, since a gap that carries the page open moves it to NO_DATA without ending
 * the breach the channel saw.
 */
export async function recordAlertPageDelivered(delivery: AlertPageDelivery): Promise<void> {
  try {
    const { count } = await prisma.alert.updateMany({
      where: { id: delivery.alertId, alertedAt: delivery.emittedAt },
      data: {
        pageDeliveredAt: delivery.at,
        ...emissionReceipt(delivery),
        pageEmailRecipient: delivery.pageEmailRecipient,
        pageSlackChannelId: delivery.pageSlackChannelId,
      },
    });
    if (count === 0) logInfo(`page delivery not recorded alert=${delivery.alertId}, row moved on`);
  } catch (error) {
    logError(`page delivery write failed alert=${delivery.alertId}`, error);
  }
}

/**
 * Ends the breach the channel saw, once its recovery has been delivered. Cleared on the
 * delivery rather than the emission: a recovery that is rolled back puts the rule back
 * in ALERT, where the [ALERT] the channel saw is still open. Only while the row still
 * reads as that recovery left it, so a recovery that settles late cannot clear the flag
 * of a breach that has started since.
 */
export async function clearAlertPageDelivered(delivery: AlertPageDelivery): Promise<void> {
  try {
    const { count } = await prisma.alert.updateMany({
      where: { id: delivery.alertId, severity: "OK", alertedAt: delivery.emittedAt },
      data: {
        pageDeliveredAt: null,
        ...emissionReceipt(delivery),
        pageEmailRecipient: delivery.pageEmailRecipient ? null : undefined,
        pageSlackChannelId: delivery.pageSlackChannelId ? null : undefined,
      },
    });
    if (count === 0) logInfo(`page delivery not cleared alert=${delivery.alertId}, row moved on`);
  } catch (error) {
    logError(`page delivery clear failed alert=${delivery.alertId}`, error);
  }
}

/** A rule whose open page an edit or a resume discarded, and whose close is still owed. */
export interface AlertCloseTarget {
  readonly alertId: string;
  readonly projectId: string;
  readonly name: string;
}

interface StoppedCloseRow {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
}

/**
 * The rules that owe a close and that no claim will ever reach: paused or parked. An
 * ACTIVE rule is left out on purpose. Its close belongs to the tick that claims it,
 * which is the only one that can tell whether a new page is about to follow and so
 * has to carry the close ahead of it. Oldest first under the claim's cap.
 */
export async function readStoppedAlertCloses(): Promise<AlertCloseTarget[]> {
  const rows = await prisma.$queryRaw<StoppedCloseRow[]>(Prisma.sql`
    SELECT a.id, a.project_id AS "projectId", a.name
    FROM alerts a
    -- Deletion is soft, so no cascade fires: a deleted project has no channel to tell.
    JOIN projects p ON p.id = a.project_id AND p.delete_time IS NULL
    WHERE a.pending_close IS NOT NULL
      AND a.status <> ${ACTIVE}
    ORDER BY a.update_time ASC
    LIMIT ${ALERT_CLAIM_LIMIT}
  `);
  return rows.map((row) => ({ alertId: row.id, projectId: row.projectId, name: row.name }));
}

/**
 * Takes the close a rule owes, and is the only thing that may: reading the marker and
 * clearing it are one statement under the row's lock, so of two ticks one gets it and
 * the other gets nothing. What comes back is the marker as it stood at the take, never
 * one read earlier, so a caller cannot send a close older than the one it cleared.
 * Null means there was nothing to take. No status in the guard: a close is owed on a
 * paused rule too.
 */
export async function takeAlertPendingClose(alertId: string): Promise<AlertPendingClose | null> {
  const rows = await prisma.$queryRaw<{ pendingClose: unknown }[]>(Prisma.sql`
    WITH taken AS (
      SELECT id, pending_close FROM alerts
      WHERE id = ${alertId} AND pending_close IS NOT NULL
      FOR UPDATE
    )
    UPDATE alerts SET pending_close = NULL
    FROM taken
    WHERE alerts.id = taken.id
    RETURNING taken.pending_close AS "pendingClose"
  `);
  const [row] = rows;
  if (row === undefined) return null;

  const pendingClose = parseAlertPendingClose(row.pendingClose);
  // Cleared either way: a value this build cannot read would otherwise be found,
  // and skipped, by every tick from here on.
  if (pendingClose === null) logError(`unreadable close marker cleared alert=${alertId}`);
  return pendingClose;
}

/**
 * Puts a taken close back when it provably reached nobody, for a later tick to send.
 * Only into an empty marker, the same rule the write services leave one under: a
 * marker written since is for a page of its own.
 */
export async function restoreAlertPendingClose(
  alertId: string,
  pendingClose: AlertPendingClose,
  unlessDeliveredAt?: Date,
): Promise<boolean> {
  const { count } = await prisma.alert.updateMany({
    where: {
      id: alertId,
      pendingClose: { equals: Prisma.DbNull },
      ...(unlessDeliveredAt && withoutEmissionReceipt(unlessDeliveredAt)),
    },
    data: { pendingClose: { ...pendingClose } },
  });
  return count === 1;
}
