/**
 * Approving a verified repair result. The approval is the attempt's own record,
 * not a chat card: it names the member and binds the exact result they saw (the
 * verification seal, the pinned base, the candidate manifest's digest, the pinned
 * input's digest and the repository), and the publisher writes only while that
 * binding still equals what the attempt holds.
 *
 * One approval per attempt. A stale tab (another row version), a changed proof
 * (another seal), a second click or a concurrent approve each write nothing.
 */
import type { PrismaClient, RepairReceipt } from "@prisma/client";
import { z } from "zod";
import { Role } from "../constants.ts";
import { hasMinRole } from "../types/index.ts";
import {
  IdSchema,
  jsonBytes,
  RepairApprovalSchema,
  RowVersionSchema,
  Sha256Schema,
  type RepairApproval,
  type RepairApprovalBinding,
} from "./contracts.ts";
import { canonicalJson } from "./digest.ts";
import {
  parseStoredRepairInput,
  storedEvidenceExpiry,
  storedRepairApprovalReadiness,
} from "./queries.ts";
import { verifiedCandidate } from "./verification.ts";

/** Most bytes of an approve request, serialized as JSON. */
export const REPAIR_APPROVE_BODY_MAX_BYTES = 1024;

/**
 * What a member's approve sends: the row version and seal of the result their
 * page shows, and the chat it was shown in (their own, or null).
 */
export const ApproveRepairAttemptRequestSchema = z
  .unknown()
  .refine((v) => jsonBytes(v) <= REPAIR_APPROVE_BODY_MAX_BYTES, {
    message: `request must serialize to at most ${REPAIR_APPROVE_BODY_MAX_BYTES} bytes`,
  })
  .pipe(
    z
      .object({ rowVersion: RowVersionSchema, seal: Sha256Schema, sessionId: IdSchema.nullable() })
      .strict(),
  );
export type ApproveRepairAttemptRequest = z.infer<typeof ApproveRepairAttemptRequestSchema>;

type BindingFields = {
  id: string;
  state: string;
  inputSha256: string;
  input: unknown;
  inputVersion: number;
};
type ReceiptFields = Pick<
  RepairReceipt,
  "kind" | "sha256" | "sizeBytes" | "exitCode" | "expiredAt"
>;

/**
 * What an approval of this attempt binds now, or null when it holds no verified
 * result (another state, an unreadable input, expired or missing evidence).
 */
export function repairApprovalBinding(
  attempt: BindingFields,
  receipts: readonly ReceiptFields[],
  evidenceExpired: boolean,
): RepairApprovalBinding | null {
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  if (!stored.supported) return null;
  const { installationId, repositoryId, owner, name, baseRef, baseSha } = stored.input.repository;
  const candidate = verifiedCandidate(
    { id: attempt.id, state: attempt.state, inputSha256: attempt.inputSha256, baseSha },
    receipts,
    evidenceExpired,
  );
  if (!candidate) return null;
  return {
    seal: candidate.seal,
    baseSha: candidate.baseSha,
    manifestSha256: candidate.manifest.sha256,
    inputSha256: attempt.inputSha256,
    repository: { installationId, repositoryId, owner, name, baseRef },
  };
}

/** A stored approval, or null when there is none or it is not readable as one. */
export function parseStoredRepairApproval(stored: unknown): RepairApproval | null {
  const parsed = RepairApprovalSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** Whether a stored approval binds exactly what the attempt holds now. */
export function approvalBindsCurrent(
  stored: unknown,
  binding: RepairApprovalBinding | null,
): boolean {
  const approval = parseStoredRepairApproval(stored);
  return (
    approval !== null &&
    binding !== null &&
    canonicalJson(approval.binding) === canonicalJson(binding)
  );
}

export type ApproveRepairAttemptResult =
  | { ok: true; approval: RepairApproval; rowVersion: number }
  | { ok: false; reason: "invalid_request"; issues: string[] }
  | { ok: false; reason: "not_ready"; blockers: string[] }
  | {
      ok: false;
      reason:
        | "not_found"
        | "forbidden"
        | "session_not_found"
        | "already_approved"
        | "not_awaiting_approval"
        | "stale"
        | "proof_changed";
    };

/**
 * Record `actorUserId`'s approval of an attempt, in one transaction:
 *   - the project row is locked FOR SHARE (a soft delete waits, or wins and is seen);
 *   - the actor must still be a MEMBER or ADMIN of its workspace;
 *   - a named chat must be the actor's own in this project (never a system session);
 *   - the attempt row is locked FOR UPDATE, so two approves are decided one after the other;
 *   - it must be unapproved, `awaiting_approval`, at the row version the actor saw,
 *     approvable (evidence complete and unexpired), and its seal must be the one the
 *     actor saw.
 * The approval is then written with a compare-and-set on the row version, which it
 * increments. The rollout switch is the caller's to check.
 */
export async function approveRepairAttempt(
  db: Pick<PrismaClient, "$transaction">,
  params: {
    projectId: string;
    attemptId: string;
    actorUserId: string;
    request: unknown;
    now?: Date;
  },
): Promise<ApproveRepairAttemptResult> {
  const parsed = ApproveRepairAttemptRequestSchema.safeParse(params.request);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_request",
      issues: parsed.error.issues
        .slice(0, 20)
        .map((issue) => `${issue.path.join(".") || "(request)"}: ${issue.message}`),
    };
  }
  const request = parsed.data;
  const { projectId, attemptId, actorUserId } = params;
  const now = params.now ?? new Date();

  return db.$transaction(async (tx): Promise<ApproveRepairAttemptResult> => {
    const projects = await tx.$queryRaw<{ workspace_id: string; trace_ttl_days: number | null }[]>`
      SELECT workspace_id, trace_ttl_days FROM projects
      WHERE id = ${projectId} AND delete_time IS NULL
      FOR SHARE`;
    const project = projects[0];
    if (!project) return { ok: false, reason: "not_found" };
    const member = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: project.workspace_id, userId: actorUserId } },
      select: { role: true },
    });
    if (!member || !hasMinRole(member.role, Role.MEMBER)) return { ok: false, reason: "forbidden" };
    if (request.sessionId !== null) {
      // A system session has no user, so it is never the actor's own.
      const session = await tx.aISession.findFirst({
        where: { id: request.sessionId, projectId, userId: actorUserId },
        select: { id: true },
      });
      if (!session) return { ok: false, reason: "session_not_found" };
    }

    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM repair_attempts
      WHERE id = ${attemptId} AND project_id = ${projectId}
      FOR UPDATE`;
    if (locked.length === 0) return { ok: false, reason: "not_found" };
    const attempt = await tx.repairAttempt.findFirst({
      where: { id: attemptId, projectId },
      include: { receipts: true },
    });
    if (!attempt) return { ok: false, reason: "not_found" };
    if (attempt.approvedAt !== null) return { ok: false, reason: "already_approved" };
    if (attempt.state !== "awaiting_approval")
      return { ok: false, reason: "not_awaiting_approval" };
    if (attempt.rowVersion !== request.rowVersion) return { ok: false, reason: "stale" };

    const { receipts, ...row } = attempt;
    const readiness = storedRepairApprovalReadiness(row, receipts, project.trace_ttl_days, now);
    if (!readiness.ready) return { ok: false, reason: "not_ready", blockers: readiness.blockers };
    const expired = storedEvidenceExpiry(row, project.trace_ttl_days, now).expired;
    const binding = repairApprovalBinding(row, receipts, expired);
    if (!binding) return { ok: false, reason: "not_ready", blockers: ["no_verified_candidate"] };
    if (binding.seal !== request.seal) return { ok: false, reason: "proof_changed" };

    const approval: RepairApproval = RepairApprovalSchema.parse({
      version: 1,
      actorUserId,
      approvedAt: now.toISOString(),
      approvedRowVersion: attempt.rowVersion,
      sessionId: request.sessionId,
      binding,
    });
    const { count } = await tx.repairAttempt.updateMany({
      where: {
        id: attemptId,
        projectId,
        rowVersion: attempt.rowVersion,
        state: "awaiting_approval",
        approvedAt: null,
      },
      data: {
        approvedBy: actorUserId,
        approvedAt: now,
        approval,
        rowVersion: { increment: 1 },
      },
    });
    if (count !== 1) return { ok: false, reason: "stale" };
    return { ok: true, approval, rowVersion: attempt.rowVersion + 1 };
  });
}
