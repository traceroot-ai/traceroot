/**
 * Repair reproduction settings, read from the environment on every call so a test
 * (or a tick) sees the current value.
 *
 * The worker runs repair reproductions only while REPAIR_ATTEMPTS_ENABLED is on;
 * each attempt also needs its project on REPAIR_ATTEMPTS_PROJECT_IDS (the same two
 * switches the web app's routes check).
 */
import cron from "node-cron";
import {
  REPAIR_PENDING_MAX_AGE_MS,
  REPAIR_REPRODUCE_MAX_DEADLINE_MS,
  REPAIR_VERIFY_MAX_DEADLINE_MS,
  REPAIR_VERIFY_MIN_DEADLINE_MS,
  repairAttemptsEnabledFor,
  repairAttemptsSwitchedOn,
} from "@traceroot/core/repair-attempts";

/** The deployment switch, read the way every service reads it. */
export function isRepairWorkerEnabled(
  value: string | undefined = process.env.REPAIR_ATTEMPTS_ENABLED,
): boolean {
  return repairAttemptsSwitchedOn({ REPAIR_ATTEMPTS_ENABLED: value });
}

/** Every 15 seconds: a start is attended, so it should not wait long for its tick. */
export const DEFAULT_REPAIR_DISPATCH_CRON = "*/15 * * * * *";
export const DEFAULT_REPAIR_REPRODUCE_CONCURRENCY = 2;
export const DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS = 20 * 60_000;

/** How long a new attempt may wait for its original case to be retained by the start. */
export const REPAIR_ORIGINAL_CASE_GRACE_MS = 2 * 60_000;
/** The reproduction lease, renewed while the agent works. */
export const REPAIR_LEASE_TTL_MS = 2 * 60_000;
export const REPAIR_LEASE_RENEW_MS = 30_000;
/** The agent call is aborted this long after the reproduction's own deadline. */
export const REPAIR_AGENT_ABORT_SLACK_MS = 60_000;
/** The shortest reproduction deadline: less than this is not enough to prepare a sandbox. */
export const MIN_REPAIR_REPRODUCE_TIMEOUT_MS = 60_000;
/** The most reproductions one worker runs at once; each holds a sandbox. */
export const MAX_REPAIR_REPRODUCE_CONCURRENCY = 16;

/** A plain decimal positive integer, or the fallback (no hex, exponent or fraction). */
function positiveInt(value: string | undefined, fallback: number): number {
  const text = (value ?? "").trim();
  if (!/^[1-9][0-9]{0,15}$/.test(text)) return fallback;
  return Number(text);
}

/**
 * Why a pending attempt must be blocked instead of run, or null: its project left
 * the rollout, or it waited past the attended window. The dispatch tick and the
 * processor apply the same rule.
 */
export function pendingBlockReason(
  attempt: { projectId: string; createTime: Date },
  env: NodeJS.ProcessEnv,
  now: Date,
): "repairs_disabled" | "dispatch_expired" | null {
  if (!repairAttemptsEnabledFor(attempt.projectId, env)) return "repairs_disabled";
  if (now.getTime() - attempt.createTime.getTime() > REPAIR_PENDING_MAX_AGE_MS) {
    return "dispatch_expired";
  }
  return null;
}

/** REPAIR_DISPATCH_CRON, or the default when it is unset, blank or not a valid expression. */
export function repairDispatchCron(): string {
  const value = process.env.REPAIR_DISPATCH_CRON?.trim();
  if (!value) return DEFAULT_REPAIR_DISPATCH_CRON;
  if (cron.validate(value)) return value;
  console.warn(
    `[Repairs] REPAIR_DISPATCH_CRON ${JSON.stringify(value)} is not a valid cron expression; using ${DEFAULT_REPAIR_DISPATCH_CRON}`,
  );
  return DEFAULT_REPAIR_DISPATCH_CRON;
}

/** At least a minute, and at most the agent's own limit, which it applies to whatever deadline it is sent. */
export function repairReproduceTimeoutMs(): number {
  const value = positiveInt(
    process.env.REPAIR_REPRODUCE_TIMEOUT_MS,
    DEFAULT_REPAIR_REPRODUCE_TIMEOUT_MS,
  );
  return Math.min(
    Math.max(value, MIN_REPAIR_REPRODUCE_TIMEOUT_MS),
    REPAIR_REPRODUCE_MAX_DEADLINE_MS,
  );
}

/** Verification runs a controller and two sandboxes: one at a time per worker unless set. */
export const DEFAULT_REPAIR_VERIFY_CONCURRENCY = 1;
export const MAX_REPAIR_VERIFY_CONCURRENCY = 8;

/**
 * At least the shortest deadline the agent takes (its reserve for the fresh
 * verifier plus the candidate's own time), and at most its limit.
 */
export function repairVerifyTimeoutMs(): number {
  const value = positiveInt(process.env.REPAIR_VERIFY_TIMEOUT_MS, REPAIR_VERIFY_MAX_DEADLINE_MS);
  return Math.min(Math.max(value, REPAIR_VERIFY_MIN_DEADLINE_MS), REPAIR_VERIFY_MAX_DEADLINE_MS);
}

export function repairVerifyConcurrency(): number {
  return Math.min(
    positiveInt(process.env.REPAIR_VERIFY_CONCURRENCY, DEFAULT_REPAIR_VERIFY_CONCURRENCY),
    MAX_REPAIR_VERIFY_CONCURRENCY,
  );
}

/**
 * Publications one worker runs at once. Each is a few dozen GitHub calls from the
 * agent's host and holds no sandbox, so this is not configurable.
 */
export const REPAIR_PUBLISH_CONCURRENCY = 2;

/** At most 16 at once. */
export function repairReproduceConcurrency(): number {
  return Math.min(
    positiveInt(process.env.REPAIR_REPRODUCE_CONCURRENCY, DEFAULT_REPAIR_REPRODUCE_CONCURRENCY),
    MAX_REPAIR_REPRODUCE_CONCURRENCY,
  );
}
