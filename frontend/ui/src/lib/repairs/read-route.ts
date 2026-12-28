/**
 * The gate and the evidence reads behind the member routes that show a repair's
 * retained files: any member of the project (the rollout switch is not consulted,
 * so turning repairs off keeps them readable), never a demo viewer, and only for an
 * attempt of this project whose project is not deleted.
 */
import type { NextResponse } from "next/server";
import { prisma } from "@traceroot/core";
import {
  getRepairAttempt,
  isRepairId,
  readRepairEvidence,
  RepairEvidenceError,
  type RepairAttemptRead,
  type RepairEvidenceKind,
} from "@traceroot/core/repair-attempts";
import { errorResponse } from "@/lib/auth-helpers";
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { requireProjectAuth } from "@/lib/route-helpers";

type Refused = { error: Response | NextResponse };

export async function requireRepairReadRoute<P extends { projectId: string; attemptId: string }>(
  params: Promise<P>,
): Promise<Refused | { error?: never; params: P; attempt: RepairAttemptRead }> {
  const auth = await requireProjectAuth(params);
  if (auth.error) return { error: auth.error };
  if (isDemoViewer(auth.membership.workspaceId, auth.membership.role)) {
    return { error: errorResponse(DEMO_VIEWER_FORBIDDEN, 403) };
  }
  const { projectId, attemptId } = auth.params;
  if (!isRepairId(attemptId)) return { error: errorResponse("Invalid repair attempt ID", 400) };
  const attempt = await getRepairAttempt(prisma, { projectId, attemptId });
  if (!attempt) return { error: errorResponse("Repair attempt not found", 404) };
  return { params: auth.params, attempt };
}

/** A refusal with a reason code the page words. */
export const repairReadRefusal = (status: number, reason: string, error: string) =>
  Response.json({ error, reason }, { status });

/**
 * One retained object at the digest its receipt names. Storage that no longer holds
 * it reads as expired (410) or missing (409); bytes that storage served but that fail
 * their digest read as no longer matching (409), never as an outage; any other
 * failure is 502.
 */
export async function readRetained(
  attempt: Pick<RepairAttemptRead, "id" | "projectId">,
  kind: RepairEvidenceKind,
  sha256: string,
): Promise<{ bytes: Uint8Array; error?: never } | { error: Response }> {
  try {
    const { bytes } = await readRepairEvidence({
      projectId: attempt.projectId,
      attemptId: attempt.id,
      kind,
      sha256,
    });
    return { bytes };
  } catch (error) {
    const status = error instanceof RepairEvidenceError ? error.status : 0;
    if (status === 410) {
      return { error: repairReadRefusal(410, "evidence_expired", "This evidence has expired") };
    }
    if (status === 404 || status === 409) {
      return {
        error: repairReadRefusal(
          409,
          "evidence_missing",
          "This evidence is not retained as recorded",
        ),
      };
    }
    // Storage answered, but the bytes are not the ones recorded (the client checks
    // every read against its digest and fails with the answer's own 2xx status).
    if (status >= 200 && status < 300) {
      console.error(`Repair attempt ${attempt.id}: ${kind} failed its digest check`);
      return {
        error: repairReadRefusal(
          409,
          "evidence_mismatch",
          "The retained evidence no longer matches its recorded digest",
        ),
      };
    }
    console.error(`Repair attempt ${attempt.id}: ${kind} not readable`, error);
    return {
      error: repairReadRefusal(502, "evidence_unavailable", "Could not read this evidence"),
    };
  }
}

/** Never cached: evidence expires, and its project's members may change. */
export const NO_STORE = { "Cache-Control": "private, no-store" } as const;
