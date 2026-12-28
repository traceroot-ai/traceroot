/**
 * Repair attempt writes. Every state change is compare-and-set on the row version
 * and the current state, inside a live (not soft-deleted) project, so two workers,
 * two tabs or a restarted service can never both advance one attempt. A running
 * stage holds a lease: only its live owner may leave it, and an expired lease is
 * interrupted (or, for publishing, reclaimed) deliberately.
 *
 * Nothing here checks the rollout switch: the route or job calling it does
 * (`repairAttemptsEnabledFor`). Nothing here reads or writes evidence bytes either:
 * that goes through the backend's internal repair-evidence routes.
 */
import { Prisma, type PrismaClient, type RepairAttempt } from "@prisma/client";
import { Role } from "../constants.ts";
import { hasMinRole } from "../types/index.ts";
import {
  CreateRepairAttemptRequestSchema,
  isLeasedRepairState,
  type LeasedRepairState,
  LEASED_REPAIR_STATES,
  REPAIR_CANCELLED_REASON,
  REPAIR_LIMITS,
  RepairReasonCodeSchema,
  type RepairAttemptState,
} from "./contracts.ts";
import { approvalBindsCurrent, repairApprovalBinding } from "./approval.ts";
import { repairInputSha256 } from "./digest.ts";
import { parseStoredRepairPublication } from "./publication.ts";
import { storedEvidenceExpiry, storedRepairApprovalReadiness } from "./queries.ts";
import { canRepairTransition, holdsRepairLease, isRepairLeaseLive } from "./rules.ts";

type Db = Pick<PrismaClient, "$transaction" | "repairAttempt">;

export type CreateRepairAttemptResult =
  | { ok: true; created: boolean; attempt: RepairAttempt }
  | { ok: false; reason: "invalid_request"; issues: string[] }
  | {
      ok: false;
      reason:
        | "project_not_found"
        | "forbidden"
        | "session_not_found"
        | "signal_not_found"
        | "idempotency_conflict";
    };

export type RepairTransitionFailure =
  | "invalid_request"
  | "not_found"
  | "stale"
  | "invalid_transition"
  | "lease_not_held"
  | "lease_held"
  | "not_ready"
  | "cancel_requested";

export type RepairTransitionResult =
  | { ok: true; attempt: RepairAttempt }
  | { ok: false; reason: RepairTransitionFailure; blockers?: string[] };

const LEASE_OWNER_MAX = 128;

/**
 * An idle attempt whose evidence has expired can only end. Any other change would
 * restart its 90 days while the retention sweep may already be deleting its objects.
 */
const EVIDENCE_EXPIRED: RepairTransitionResult = {
  ok: false,
  reason: "not_ready",
  blockers: ["evidence_expired"],
};

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function validLeaseRequest(owner: string, ttlMs: number): boolean {
  return (
    typeof owner === "string" &&
    owner.length > 0 &&
    owner.length <= LEASE_OWNER_MAX &&
    Number.isInteger(ttlMs) &&
    ttlMs > 0 &&
    ttlMs <= REPAIR_LIMITS.maxLeaseMs
  );
}

/**
 * Create an attempt, or return the one this key already created.
 *
 * The request is parsed strictly first. Then, in one transaction, the project row is
 * locked (FOR SHARE: a soft delete waits for this insert, or wins and is seen), and
 * the initiator must be a MEMBER or ADMIN of its workspace. A session must be the
 * initiator's own in this project, and a signal must belong to this project. The
 * same key with the same input and session returns the existing attempt; with
 * anything else it is refused. The input is never edited afterwards.
 */
export async function createRepairAttempt(
  db: Db,
  params: {
    projectId: string;
    initiatorUserId: string;
    request: unknown;
    /**
     * When the trace being repaired started: its root span's start, else the
     * earliest span stored when the attempt starts. Determined by the server, never
     * by the request: the attempt's evidence ages from it under the trace TTL.
     */
    sourceTraceStartTime: Date;
    now?: Date;
  },
): Promise<CreateRepairAttemptResult> {
  const parsed = CreateRepairAttemptRequestSchema.safeParse(params.request);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_request",
      issues: parsed.error.issues
        .slice(0, 20)
        .map((issue) => `${issue.path.join(".") || "(request)"}: ${issue.message}`),
    };
  }
  const { idempotencyKey, sessionId, input } = parsed.data;
  const { projectId, initiatorUserId, sourceTraceStartTime } = params;
  if (!(sourceTraceStartTime instanceof Date) || Number.isNaN(sourceTraceStartTime.getTime())) {
    return { ok: false, reason: "invalid_request", issues: ["sourceTraceStartTime: not a time"] };
  }
  const inputSha256 = repairInputSha256(input);
  const now = params.now ?? new Date();
  const key = {
    projectId_initiatorUserId_idempotencyKey: { projectId, initiatorUserId, idempotencyKey },
  };
  const replay = (existing: RepairAttempt): CreateRepairAttemptResult =>
    existing.inputSha256 === inputSha256 && existing.sessionId === sessionId
      ? { ok: true, created: false, attempt: existing }
      : { ok: false, reason: "idempotency_conflict" };

  try {
    return await db.$transaction(async (tx) => {
      const projects = await tx.$queryRaw<{ workspace_id: string }[]>`
        SELECT workspace_id FROM projects
        WHERE id = ${projectId} AND delete_time IS NULL
        FOR SHARE`;
      const workspaceId = projects[0]?.workspace_id;
      if (!workspaceId) return { ok: false, reason: "project_not_found" } as const;

      const member = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: initiatorUserId } },
        select: { role: true },
      });
      if (!member || !hasMinRole(member.role, Role.MEMBER)) {
        return { ok: false, reason: "forbidden" } as const;
      }
      if (sessionId !== null) {
        const session = await tx.aISession.findFirst({
          where: { id: sessionId, projectId, userId: initiatorUserId },
          select: { id: true },
        });
        if (!session) return { ok: false, reason: "session_not_found" } as const;
      }
      if (input.source.signalId !== null) {
        const signal = await tx.signal.findFirst({
          where: { id: input.source.signalId, projectId },
          select: { id: true },
        });
        if (!signal) return { ok: false, reason: "signal_not_found" } as const;
      }

      const existing = await tx.repairAttempt.findUnique({ where: key });
      if (existing) return replay(existing);
      const attempt = await tx.repairAttempt.create({
        data: {
          projectId,
          initiatorUserId,
          idempotencyKey,
          sessionId,
          inputVersion: input.version,
          input,
          inputSha256,
          sourceTraceStartTime,
          state: "pending",
          lastStateChangeAt: now,
          createTime: now,
        },
      });
      return { ok: true, created: true, attempt } as const;
    });
  } catch (error) {
    // A concurrent create with the same key committed first.
    if (!isUniqueViolation(error)) throw error;
    const existing = await findRepairAttemptByKey(db, key.projectId_initiatorUserId_idempotencyKey);
    if (!existing) return { ok: false, reason: "project_not_found" };
    return replay(existing);
  }
}

/** The attempt this member's idempotency key already created in a live project, or null. */
export async function findRepairAttemptByKey(
  db: Pick<PrismaClient, "repairAttempt">,
  key: { projectId: string; initiatorUserId: string; idempotencyKey: string },
): Promise<RepairAttempt | null> {
  return db.repairAttempt.findFirst({ where: { ...key, project: { deleteTime: null } } });
}

async function findLiveAttempt(db: Db, projectId: string, attemptId: string) {
  return db.repairAttempt.findFirst({
    where: { id: attemptId, projectId, project: { deleteTime: null } },
    include: {
      receipts: {
        select: { kind: true, sha256: true, sizeBytes: true, exitCode: true, expiredAt: true },
      },
      project: { select: { traceTtlDays: true } },
    },
  });
}

/**
 * Move an attempt to a non-leased state. The caller passes the row version it read;
 * if anything changed since, nothing is written and `stale` comes back. Leaving a
 * leased state needs the live lease owner, and once a member's cancel is recorded
 * the owner may only block the attempt (`cancel_requested` otherwise), which stores
 * the reason `cancelled` whatever the owner gave. Leased states are entered only
 * through `claimRepairAttemptLease`, and `interrupted` only through
 * `interruptExpiredRepairAttempt`. `published` needs a stored publication with its
 * pull request.
 */
export async function transitionRepairAttempt(
  db: Db,
  params: {
    projectId: string;
    attemptId: string;
    expectedRowVersion: number;
    to: RepairAttemptState;
    reason?: string | null;
    leaseOwner?: string | null;
    now?: Date;
  },
): Promise<RepairTransitionResult> {
  const now = params.now ?? new Date();
  let reason = params.reason ?? null;
  if (reason !== null && !RepairReasonCodeSchema.safeParse(reason).success) {
    return { ok: false, reason: "invalid_request" };
  }
  if (isLeasedRepairState(params.to) || params.to === "interrupted") {
    return { ok: false, reason: "invalid_transition" };
  }
  const current = await findLiveAttempt(db, params.projectId, params.attemptId);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.rowVersion !== params.expectedRowVersion) return { ok: false, reason: "stale" };
  if (!canRepairTransition(current.state, params.to)) {
    return { ok: false, reason: "invalid_transition" };
  }
  const leased = isLeasedRepairState(current.state);
  if (leased && !(params.leaseOwner && holdsRepairLease(current, params.leaseOwner, now))) {
    return { ok: false, reason: "lease_not_held" };
  }
  if (
    params.to === "awaiting_approval" &&
    storedEvidenceExpiry(current, current.project.traceTtlDays, now).expired
  ) {
    return EVIDENCE_EXPIRED;
  }
  // Published means a pull request exists on the approved commit, and says which.
  if (
    params.to === "published" &&
    !parseStoredRepairPublication(current.publication)?.pullRequest
  ) {
    return { ok: false, reason: "not_ready", blockers: ["publication_incomplete"] };
  }
  // A cancel recorded while the stage runs fences its holder: it can only block.
  const cancelled = leased && current.cancelRequestedAt !== null;
  if (cancelled) {
    if (params.to !== "blocked") return { ok: false, reason: "cancel_requested" };
    reason = REPAIR_CANCELLED_REASON;
  }

  const { count } = await db.repairAttempt.updateMany({
    where: {
      id: current.id,
      projectId: params.projectId,
      rowVersion: current.rowVersion,
      state: current.state,
      project: { deleteTime: null },
      ...(leased ? { leaseOwner: params.leaseOwner, leaseExpiresAt: { gt: now } } : {}),
      ...(leased && !cancelled ? { cancelRequestedAt: null } : {}),
    },
    data: {
      state: params.to,
      stateReason: reason,
      rowVersion: { increment: 1 },
      leaseOwner: null,
      leaseExpiresAt: null,
      lastStateChangeAt: now,
    },
  });
  if (count !== 1) {
    // A cancel recorded between the read and the write leaves the row version alone:
    // decide again with it.
    const cancelledSince =
      leased &&
      !cancelled &&
      (await db.repairAttempt.findFirst({
        where: {
          id: current.id,
          rowVersion: current.rowVersion,
          state: current.state,
          cancelRequestedAt: { not: null },
        },
        select: { id: true },
      }));
    return cancelledSince ? transitionRepairAttempt(db, params) : { ok: false, reason: "stale" };
  }
  const { receipts: _receipts, project: _project, ...attempt } = current;
  return {
    ok: true,
    attempt: {
      ...attempt,
      state: params.to,
      stateReason: reason,
      rowVersion: current.rowVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastStateChangeAt: now,
    },
  };
}

/**
 * Enter a leased state as `owner`, until `now + ttlMs`. Compare-and-set like every
 * transition, so of two claimers exactly one wins. `publishing` is entered only when
 * approval readiness holds and a member's approval binds exactly the result the
 * attempt holds, and is re-entered (same state, new owner) only once the previous
 * publisher's lease has run out, so it reconciles what was published.
 */
export async function claimRepairAttemptLease(
  db: Db,
  params: {
    projectId: string;
    attemptId: string;
    expectedRowVersion: number;
    to: LeasedRepairState;
    owner: string;
    ttlMs: number;
    now?: Date;
  },
): Promise<RepairTransitionResult> {
  const now = params.now ?? new Date();
  if (!isLeasedRepairState(params.to) || !validLeaseRequest(params.owner, params.ttlMs)) {
    return { ok: false, reason: "invalid_request" };
  }
  const current = await findLiveAttempt(db, params.projectId, params.attemptId);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.rowVersion !== params.expectedRowVersion) return { ok: false, reason: "stale" };
  if (!canRepairTransition(current.state, params.to)) {
    return { ok: false, reason: "invalid_transition" };
  }
  const reclaim = current.state === params.to;
  if (reclaim && isRepairLeaseLive(current, now)) return { ok: false, reason: "lease_held" };
  if (params.to === "publishing" && !reclaim) {
    const readiness = storedRepairApprovalReadiness(
      current,
      current.receipts,
      current.project.traceTtlDays,
      now,
    );
    if (!readiness.ready) return { ok: false, reason: "not_ready", blockers: readiness.blockers };
    // Only the result a member approved is published, and only while the attempt
    // still holds exactly that result.
    if (current.approvedAt === null) {
      return { ok: false, reason: "not_ready", blockers: ["not_approved"] };
    }
    const binding = repairApprovalBinding(current, current.receipts, false);
    if (!approvalBindsCurrent(current.approval, binding)) {
      return { ok: false, reason: "not_ready", blockers: ["approval_stale"] };
    }
  } else if (!reclaim && storedEvidenceExpiry(current, current.project.traceTtlDays, now).expired) {
    return EVIDENCE_EXPIRED;
  }

  const leaseExpiresAt = new Date(now.getTime() + params.ttlMs);
  const { count } = await db.repairAttempt.updateMany({
    where: {
      id: current.id,
      projectId: params.projectId,
      rowVersion: current.rowVersion,
      state: current.state,
      project: { deleteTime: null },
      ...(reclaim ? { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] } : {}),
    },
    data: {
      state: params.to,
      stateReason: null,
      rowVersion: { increment: 1 },
      leaseOwner: params.owner,
      leaseExpiresAt,
      // A reclaim keeps the stage, so it keeps the retention clock too.
      ...(reclaim ? {} : { lastStateChangeAt: now }),
    },
  });
  if (count !== 1) return { ok: false, reason: "stale" };
  const { receipts: _receipts, project: _project, ...attempt } = current;
  return {
    ok: true,
    attempt: {
      ...attempt,
      state: params.to,
      stateReason: null,
      rowVersion: current.rowVersion + 1,
      leaseOwner: params.owner,
      leaseExpiresAt,
      lastStateChangeAt: reclaim ? current.lastStateChangeAt : now,
    },
  };
}

/**
 * Extend a live lease held by `owner`. Fenced by owner and expiry rather than the
 * row version, so a holder renewing on a timer never invalidates the version it
 * will transition with. A lease that already ran out cannot be renewed.
 */
export async function renewRepairAttemptLease(
  db: Pick<PrismaClient, "repairAttempt">,
  params: { projectId: string; attemptId: string; owner: string; ttlMs: number; now?: Date },
): Promise<{ ok: true; leaseExpiresAt: Date } | { ok: false }> {
  const now = params.now ?? new Date();
  if (!validLeaseRequest(params.owner, params.ttlMs)) return { ok: false };
  const leaseExpiresAt = new Date(now.getTime() + params.ttlMs);
  const { count } = await db.repairAttempt.updateMany({
    where: {
      id: params.attemptId,
      projectId: params.projectId,
      state: { in: [...LEASED_REPAIR_STATES] },
      leaseOwner: params.owner,
      leaseExpiresAt: { gt: now },
      project: { deleteTime: null },
    },
    data: { leaseExpiresAt },
  });
  return count === 1 ? { ok: true, leaseExpiresAt } : { ok: false };
}

/** Running stages whose lease expiry moves them to `interrupted`. */
export const INTERRUPTIBLE_REPAIR_STATES = ["reproducing", "verifying"] as const;

/**
 * Mark a reproducing or verifying attempt whose lease ran out as `interrupted`
 * (reason `lease_expired`), so the repair reclaimer may then destroy its sandboxes.
 * A live lease is never interrupted, and a publishing attempt never is: it is
 * reclaimed instead, because its external writes must be reconciled. Works for
 * soft-deleted projects too, whose sandboxes still need cleaning up.
 */
export async function interruptExpiredRepairAttempt(
  db: Pick<PrismaClient, "repairAttempt">,
  params: { attemptId: string; now?: Date },
): Promise<RepairTransitionResult> {
  const now = params.now ?? new Date();
  const current = await db.repairAttempt.findUnique({ where: { id: params.attemptId } });
  if (!current) return { ok: false, reason: "not_found" };
  if (!(INTERRUPTIBLE_REPAIR_STATES as readonly string[]).includes(current.state)) {
    return { ok: false, reason: "invalid_transition" };
  }
  if (isRepairLeaseLive(current, now)) return { ok: false, reason: "lease_held" };
  const { count } = await db.repairAttempt.updateMany({
    where: {
      id: current.id,
      rowVersion: current.rowVersion,
      state: current.state,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
    },
    data: {
      state: "interrupted",
      stateReason: "lease_expired",
      rowVersion: { increment: 1 },
      leaseOwner: null,
      leaseExpiresAt: null,
      lastStateChangeAt: now,
    },
  });
  if (count !== 1) return { ok: false, reason: "stale" };
  return {
    ok: true,
    attempt: {
      ...current,
      state: "interrupted",
      stateReason: "lease_expired",
      rowVersion: current.rowVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastStateChangeAt: now,
    },
  };
}

export interface ExpiredRepairLease {
  attemptId: string;
  projectId: string;
  state: string;
  rowVersion: number;
  leaseOwner: string;
  leaseExpiresAt: Date;
}

/**
 * Attempts whose lease has run out, oldest first, for the repair reclaimer. Includes
 * soft-deleted projects, whose sandboxes still need destroying. Returns ids and
 * states only, never inputs or evidence. With `states`, only attempts in those
 * states are listed, so a caller that acts on some states never has its batch
 * filled by the others (expired `publishing` leases ahead of expired reproductions).
 * With `liveProjects`, soft-deleted projects' attempts are left out, so a caller that
 * can only act on live projects (publication) never has its batch filled by rows it
 * will skip forever.
 */
export async function listExpiredRepairLeases(
  db: Pick<PrismaClient, "repairAttempt">,
  params: {
    now?: Date;
    limit?: number;
    states?: readonly LeasedRepairState[];
    liveProjects?: boolean;
  } = {},
): Promise<ExpiredRepairLease[]> {
  const now = params.now ?? new Date();
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const rows = await db.repairAttempt.findMany({
    where: {
      leaseOwner: { not: null },
      leaseExpiresAt: { lte: now },
      ...(params.states ? { state: { in: [...params.states] } } : {}),
      ...(params.liveProjects ? { project: { deleteTime: null } } : {}),
    },
    orderBy: { leaseExpiresAt: "asc" },
    take: limit,
    select: {
      id: true,
      projectId: true,
      state: true,
      rowVersion: true,
      leaseOwner: true,
      leaseExpiresAt: true,
    },
  });
  return rows.map((row) => ({
    attemptId: row.id,
    projectId: row.projectId,
    state: row.state,
    rowVersion: row.rowVersion,
    leaseOwner: row.leaseOwner!,
    leaseExpiresAt: row.leaseExpiresAt!,
  }));
}
