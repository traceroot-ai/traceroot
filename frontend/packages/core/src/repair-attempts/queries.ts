/**
 * Repair attempt reads. Every read is scoped to one project and filters the
 * project's `deleteTime`, so a soft-deleted project's attempts become unreadable at
 * once, and an attempt id from another project reads as missing.
 */
import type { PrismaClient, RepairAttempt, RepairReceipt } from "@prisma/client";
import {
  RepairAttemptInputSchema,
  RepairAttemptReadSchema,
  type RepairAttemptInputV1,
  type RepairAttemptRead,
} from "./contracts.ts";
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

/** The read shape of an attempt row, its receipts and its project's trace TTL. */
export function toRepairAttemptRead(
  attempt: RepairAttempt,
  receipts: readonly RepairReceipt[],
  traceTtlDays: number | null,
  now: Date,
): RepairAttemptRead {
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  const evidenceExpiresAt = repairEvidenceExpiresAt(attempt.lastStateChangeAt, traceTtlDays);
  const evidenceExpired =
    attempt.evidenceExpiredAt !== null || evidenceExpiresAt.getTime() <= now.getTime();
  const approval = repairApprovalReadiness(
    {
      state: attempt.state,
      inputSupported: stored.supported,
      evidenceExpiredAt: attempt.evidenceExpiredAt,
      evidenceExpiresAt,
      receipts,
    },
    now,
  );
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
    baselineConfirmedBy: attempt.initiatorUserId,
    baselineConfirmedAt: attempt.createTime.toISOString(),
    lastStateChangeAt: attempt.lastStateChangeAt.toISOString(),
    evidenceExpiresAt: evidenceExpiresAt.toISOString(),
    evidenceExpired,
    createTime: attempt.createTime.toISOString(),
    receipts: receipts.map((receipt) => ({
      kind: receipt.kind,
      sha256: receipt.sha256,
      sizeBytes: receipt.sizeBytes,
      contentType: receipt.contentType,
      exitCode: receipt.exitCode,
      createTime: receipt.createTime.toISOString(),
      expired: receipt.expiredAt !== null || evidenceExpired,
    })),
    approval,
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
