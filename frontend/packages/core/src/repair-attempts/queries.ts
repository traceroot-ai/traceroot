/**
 * Repair attempt reads. Every read is scoped to one project and filters the
 * project's `deleteTime`, so a soft-deleted project's attempts become unreadable at
 * once, and an attempt id from another project reads as missing.
 */
import type { PrismaClient, RepairAttempt, RepairReceipt } from "@prisma/client";
import {
  RepairApprovalSchema,
  RepairAttemptInputSchema,
  RepairAttemptReadSchema,
  RepairPublicationSchema,
  type RepairAttemptInputV1,
  type RepairAttemptRead,
} from "./contracts.ts";
import { verifiedCandidate } from "./verification.ts";
import { isRepairLeaseLive, repairApprovalReadiness, repairEvidenceExpiresAt } from "./rules.ts";

/** Parse a stored input; an unknown version or shape reads as unsupported, never as valid. */
export function parseStoredRepairInput(
  stored: unknown,
  inputVersion: number,
): { supported: true; input: RepairAttemptInputV1 } | { supported: false } {
  const parsed = RepairAttemptInputSchema.safeParse(stored);
  if (!parsed.success || parsed.data.version !== inputVersion) return { supported: false };
  return { supported: true, input: parsed.data };
}

type ReadinessFields = Pick<
  RepairAttempt,
  | "state"
  | "input"
  | "inputVersion"
  | "evidenceExpiredAt"
  | "lastStateChangeAt"
  | "sourceTraceStartTime"
>;

/** When the attempt's evidence expires, and whether it already has, by sweep or by time. */
export function storedEvidenceExpiry(
  attempt: Pick<RepairAttempt, "evidenceExpiredAt" | "lastStateChangeAt" | "sourceTraceStartTime">,
  traceTtlDays: number | null,
  now: Date,
) {
  const expiresAt = repairEvidenceExpiresAt({
    lastStateChangeAt: attempt.lastStateChangeAt,
    sourceTraceStartTime: attempt.sourceTraceStartTime,
    traceTtlDays,
  });
  return {
    expiresAt,
    expired: attempt.evidenceExpiredAt !== null || expiresAt.getTime() <= now.getTime(),
  };
}

/**
 * Whether a stored attempt can be approved now. The one place approval readiness
 * is computed: the read shape shows it, and the publishing claim refuses without it.
 */
export function storedRepairApprovalReadiness(
  attempt: ReadinessFields,
  receipts: readonly { kind: string; expiredAt: Date | null }[],
  traceTtlDays: number | null,
  now: Date,
) {
  return repairApprovalReadiness(
    {
      state: attempt.state,
      inputSupported: parseStoredRepairInput(attempt.input, attempt.inputVersion).supported,
      evidenceExpiredAt: attempt.evidenceExpiredAt,
      evidenceExpiresAt: storedEvidenceExpiry(attempt, traceTtlDays, now).expiresAt,
      receipts,
    },
    now,
  );
}

/** The read shape of an attempt row, its receipts and its project's trace TTL. */
export function toRepairAttemptRead(
  attempt: RepairAttempt,
  receipts: readonly RepairReceipt[],
  traceTtlDays: number | null,
  now: Date,
): RepairAttemptRead {
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  const evidence = storedEvidenceExpiry(attempt, traceTtlDays, now);
  const approval = storedRepairApprovalReadiness(attempt, receipts, traceTtlDays, now);
  return RepairAttemptReadSchema.parse({
    id: attempt.id,
    projectId: attempt.projectId,
    initiatorUserId: attempt.initiatorUserId,
    sessionId: attempt.sessionId,
    state: attempt.state,
    stateReason: attempt.stateReason,
    rowVersion: attempt.rowVersion,
    leaseLive: isRepairLeaseLive(attempt, now),
    leaseExpiresAt: attempt.leaseExpiresAt?.toISOString() ?? null,
    inputVersion: attempt.inputVersion,
    inputSupported: stored.supported,
    input: stored.supported ? stored.input : null,
    inputSha256: attempt.inputSha256,
    sourceTraceStartTime: attempt.sourceTraceStartTime.toISOString(),
    baselineConfirmedBy: attempt.initiatorUserId,
    baselineConfirmedAt: attempt.createTime.toISOString(),
    lastStateChangeAt: attempt.lastStateChangeAt.toISOString(),
    evidenceExpiresAt: evidence.expiresAt.toISOString(),
    evidenceExpired: evidence.expired,
    createTime: attempt.createTime.toISOString(),
    receipts: receipts.map((receipt) => ({
      kind: receipt.kind,
      sha256: receipt.sha256,
      sizeBytes: receipt.sizeBytes,
      contentType: receipt.contentType,
      exitCode: receipt.exitCode,
      createTime: receipt.createTime.toISOString(),
      expired: receipt.expiredAt !== null || evidence.expired,
    })),
    approval,
    verification: verifiedCandidate(
      {
        id: attempt.id,
        state: attempt.state,
        inputSha256: attempt.inputSha256,
        baseSha: stored.supported ? stored.input.repository.baseSha : null,
      },
      receipts,
      evidence.expired,
    ),
    // Stored as the agent and the approve route wrote them; unreadable reads as none.
    approvalRecord: RepairApprovalSchema.safeParse(attempt.approval).data ?? null,
    publication: RepairPublicationSchema.safeParse(attempt.publication).data ?? null,
  });
}

/**
 * One attempt with its receipts, or null when it does not exist, belongs to another
 * project, or its project is soft-deleted. Never returns storage keys or the lease
 * owner.
 */
export async function getRepairAttempt(
  db: Pick<PrismaClient, "repairAttempt">,
  params: { projectId: string; attemptId: string; now?: Date },
): Promise<RepairAttemptRead | null> {
  const row = await db.repairAttempt.findFirst({
    where: { id: params.attemptId, projectId: params.projectId, project: { deleteTime: null } },
    include: {
      receipts: { orderBy: [{ createTime: "asc" }, { kind: "asc" }] },
      project: { select: { traceTtlDays: true } },
    },
  });
  if (!row) return null;
  const { receipts, project, ...attempt } = row;
  return toRepairAttemptRead(attempt, receipts, project.traceTtlDays, params.now ?? new Date());
}
