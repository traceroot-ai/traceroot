import {
  type AlertDeliveryTargets,
  DEFAULT_ALERT_NO_DATA_MODE,
  clampRenotifyInterval,
  isAlertAggregation,
  isAlertNoDataMode,
  isAlertSeverity,
  isAlertThresholdOperator,
  isAlertView,
  isAlertWindow,
  type AlertAggregation,
  type AlertFilter,
  type AlertNoDataMode,
  type AlertRenotify,
  type AlertSeverity,
  type AlertThresholdOperator,
  type AlertView,
  type AlertWindow,
} from "@traceroot/core";
import type { AlertRuntimeState } from "./severity-state-machine.js";

/** Structural rather than the Prisma row type, so parsing stays client-free. */
export interface AlertRowLike {
  readonly emailRecipient?: string | null;
  readonly slackEnabled?: boolean;
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly view: string;
  readonly measure: string;
  readonly aggregation: string;
  readonly filters: unknown;
  readonly window: string;
  readonly thresholdOperator: string;
  readonly threshold: unknown;
  readonly renotify: unknown;
  readonly noDataMode: string;
  readonly severity: string;
  readonly severityChangedAt: Date | null;
  readonly alertedAt: Date | null;
  readonly lastNotifyStatus: string | null;
  readonly lastNotifyError: string | null;
  readonly lastNotifyAt: Date | null;
  readonly lastNotifySeverity: string | null;
  /** The workspace Slack integration's `updateTime`; the claim reads it only for a failed page. */
  readonly slackUpdatedAt: Date | null;
}

/** The last delivery attempt, and when Slack's settings last moved, for a retry to judge. */
export interface AlertLastDelivery {
  readonly status: string | null;
  readonly error: string | null;
  readonly at: Date | null;
  /** What that attempt announced. Null when it predates the column, or cannot be read. */
  readonly severity: AlertSeverity | null;
  readonly slackUpdatedAt: Date | null;
}

export interface AlertRule {
  readonly targets?: AlertDeliveryTargets;
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly view: AlertView;
  readonly measure: string;
  readonly aggregation: AlertAggregation;
  readonly filters: readonly AlertFilter[];
  readonly window: AlertWindow;
  readonly thresholdOperator: AlertThresholdOperator;
  readonly threshold: number;
  readonly renotify: AlertRenotify;
  readonly noDataMode: AlertNoDataMode;
  readonly state: AlertRuntimeState;
  readonly lastDelivery: AlertLastDelivery;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `threshold` arrives as a Prisma Decimal, which is neither number nor string. */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (isRecord(value) && typeof value.toNumber === "function") {
    const parsed = (value.toNumber as () => unknown)();
    return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseRenotify(value: unknown): AlertRenotify | null {
  if (!isRecord(value)) return null;
  if (value.mode === "OFF") return { mode: "OFF" };
  if (value.mode !== "EVERY") return null;
  const minutes = toFiniteNumber(value.intervalMinutes);
  if (minutes === null) return null;
  return { mode: "EVERY", intervalMinutes: clampRenotifyInterval(minutes) };
}

/** Scalar only, matching `AlertFilterValue`: no set operator exists to read an array. */
function isFilterValue(value: unknown): boolean {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isFilterShaped(entry: unknown): entry is AlertFilter {
  return (
    isRecord(entry) &&
    typeof entry.field === "string" &&
    typeof entry.op === "string" &&
    (entry.key === undefined || typeof entry.key === "string") &&
    isFilterValue(entry.value)
  );
}

/**
 * Null for a stored filter that cannot form a predicate, so the row is dropped
 * after its claim rather than sent on to fail evaluation. The caller parks such
 * a row: no later tick can read what this one could not.
 */
function parseFilters(value: unknown): readonly AlertFilter[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isFilterShaped)) return null;
  // Rebuilt from the known keys: an extra stored property 422s the whole chunk.
  return value.map((entry) =>
    entry.key === undefined
      ? { field: entry.field, op: entry.op, value: entry.value }
      : { field: entry.field, key: entry.key, op: entry.op, value: entry.value },
  );
}

function parseState(row: AlertRowLike): AlertRuntimeState {
  return {
    severity: isAlertSeverity(row.severity) ? row.severity : "UNKNOWN",
    severityChangedAt: row.severityChangedAt,
    alertedAt: row.alertedAt,
  };
}

/**
 * Never defaulted, unlike the rule's own severity: a replay announces exactly this,
 * so a value it cannot read leaves nothing to announce.
 */
function parseNotifySeverity(value: string | null): AlertSeverity | null {
  return value !== null && isAlertSeverity(value) ? value : null;
}

/** Null when the stored rule can no longer be evaluated; the caller skips it. */
export function parseAlertRule(row: AlertRowLike): AlertRule | null {
  const threshold = toFiniteNumber(row.threshold);
  const filters = parseFilters(row.filters);
  const renotify = parseRenotify(row.renotify);

  if (
    !isAlertView(row.view) ||
    !isAlertAggregation(row.aggregation) ||
    !isAlertWindow(row.window) ||
    !isAlertThresholdOperator(row.thresholdOperator) ||
    threshold === null ||
    filters === null ||
    renotify === null
  ) {
    return null;
  }

  return {
    id: row.id,
    projectId: row.projectId,
    targets: {
      ...(row.emailRecipient ? { email: row.emailRecipient } : {}),
      ...(row.slackEnabled !== false ? { slack: "" } : {}),
    },
    name: row.name,
    view: row.view,
    measure: row.measure,
    aggregation: row.aggregation,
    filters,
    window: row.window,
    thresholdOperator: row.thresholdOperator,
    threshold,
    renotify,
    // A mode this build does not know still leaves an evaluable rule, and the
    // default is the reading that decides the least.
    noDataMode: isAlertNoDataMode(row.noDataMode) ? row.noDataMode : DEFAULT_ALERT_NO_DATA_MODE,
    state: parseState(row),
    lastDelivery: {
      status: row.lastNotifyStatus,
      error: row.lastNotifyError,
      at: row.lastNotifyAt,
      severity: parseNotifySeverity(row.lastNotifySeverity),
      slackUpdatedAt: row.slackUpdatedAt,
    },
  };
}
