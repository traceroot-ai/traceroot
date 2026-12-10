/**
 * The rules of a repair attempt that need no database: which state changes are
 * allowed, whether a lease is live, when evidence expires, and whether an attempt
 * can be approved. Callers in every service use these, so a stale tab, a second
 * worker and the read route all decide the same way.
 */
import {
  APPROVAL_REQUIRED_EVIDENCE,
  isLeasedRepairState,
  isRepairAttemptState,
  REPAIR_LIMITS,
  REPAIR_TRANSITIONS,
  type RepairApprovalReadiness,
  type RepairAttemptState,
} from "./contracts.ts";

/** Whether `from → to` is in the transition table. Unknown states never transition. */
export function canRepairTransition(from: string, to: string): boolean {
  if (!isRepairAttemptState(from) || !isRepairAttemptState(to)) return false;
  return REPAIR_TRANSITIONS[from].includes(to);
}

export interface RepairLease {
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
}

/** A lease is live while it has an owner and its expiry is still ahead. */
export function isRepairLeaseLive(lease: RepairLease, now: Date): boolean {
  return (
    lease.leaseOwner !== null &&
    lease.leaseExpiresAt !== null &&
    lease.leaseExpiresAt.getTime() > now.getTime()
  );
}

/** Whether `owner` holds a live lease on a leased state. */
export function holdsRepairLease(
  attempt: RepairLease & { state: string },
  owner: string,
  now: Date,
): boolean {
  return (
    isLeasedRepairState(attempt.state) &&
    attempt.leaseOwner === owner &&
    isRepairLeaseLive(attempt, now)
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days evidence is kept after the attempt's last state change: the project's raw
 * `traceTtlDays` when it is set and shorter, else 90. No floor: evidence holds
 * payloads copied from traces, so it never outlives a shorter project setting.
 */
export function repairEvidenceRetentionDays(traceTtlDays: number | null | undefined): number {
  if (traceTtlDays === null || traceTtlDays === undefined || !Number.isInteger(traceTtlDays)) {
    return REPAIR_LIMITS.retentionDays;
  }
  if (traceTtlDays <= 0) return REPAIR_LIMITS.retentionDays;
  return Math.min(REPAIR_LIMITS.retentionDays, traceTtlDays);
}

export function repairEvidenceExpiresAt(
  lastStateChangeAt: Date,
  traceTtlDays: number | null | undefined,
): Date {
  return new Date(lastStateChangeAt.getTime() + repairEvidenceRetentionDays(traceTtlDays) * DAY_MS);
}

/** What approval readiness looks at. */
export interface RepairApprovalView {
  state: string;
  inputSupported: boolean;
  /** Set by the sweep once the attempt's objects are deleted. */
  evidenceExpiredAt: Date | null;
  /** When the evidence expires, even if the sweep has not run yet. */
  evidenceExpiresAt: Date;
  receipts: readonly { kind: string; expiredAt: Date | null }[];
}

/**
 * Whether an attempt can be approved now, and what stops it. Fails closed: an
 * unknown state, an input this build cannot read, expired evidence, or any required
 * evidence missing or expired each block approval.
 */
export function repairApprovalReadiness(
  view: RepairApprovalView,
  now: Date,
): RepairApprovalReadiness {
  const blockers: string[] = [];
  if (!isRepairAttemptState(view.state)) blockers.push("unknown_state");
  else if (view.state !== ("awaiting_approval" satisfies RepairAttemptState)) {
    blockers.push("not_awaiting_approval");
  }
  if (!view.inputSupported) blockers.push("unsupported_input_version");
  if (view.evidenceExpiredAt !== null || view.evidenceExpiresAt.getTime() <= now.getTime()) {
    blockers.push("evidence_expired");
  }
  const byKind = new Map(view.receipts.map((r) => [r.kind, r]));
  for (const kind of APPROVAL_REQUIRED_EVIDENCE) {
    const receipt = byKind.get(kind);
    if (!receipt) blockers.push(`missing_evidence:${kind}`);
    else if (receipt.expiredAt !== null) blockers.push(`expired_evidence:${kind}`);
  }
  return { ready: blockers.length === 0, blockers };
}
