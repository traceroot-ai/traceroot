import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma, Role } from "@traceroot/core";
import { errorResponse, successResponse } from "@/lib/auth-helpers";
import { parseJsonObject, readDeleteReason, requireProjectAuth } from "@/lib/route-helpers";
import { deleteAlert, updateAlert } from "@/lib/write-services/alerts";
import { isDemoViewer } from "@/lib/demo-workspace";
import { alertSelect, serializeAlert } from "../serialize";

type RouteParams = { params: Promise<{ projectId: string; alertId: string }> };

async function handleGET(_req: NextRequest, { params }: RouteParams) {
  const auth = await requireProjectAuth(params);
  if (auth.error) return auth.error;
  const { projectId, alertId } = auth.params;

  const alert = await prisma.alert.findFirst({
    where: { id: alertId, projectId },
    select: alertSelect,
  });
  if (!alert) return errorResponse("Alert not found", 404);

  const record = await serializeAlert(alert);
  const { role, workspaceId } = auth.membership;
  return successResponse({
    alert: isDemoViewer(workspaceId, role) ? { ...record, channels: undefined } : record,
  });
}

// Thin adapters over the write service, which owns the merged-rule
// validation, the cold start on a rule change, the parked re-arm, the diff
// and the audit row.
async function handlePATCH(req: NextRequest, { params }: RouteParams) {
  const auth = await requireProjectAuth(params, Role.MEMBER);
  if (auth.error) return auth.error;
  const { projectId, alertId } = auth.params;

  const parsed = await parseJsonObject(req);
  if (parsed.error) return parsed.error;

  const result = await updateAlert({
    actorUserId: auth.user.id,
    projectId,
    alertId,
    patch: parsed.body,
    provenance: { transport: "ui" },
  });
  if (!result.ok) return errorResponse(result.error, result.status);
  return successResponse({ alert: result.data });
}

async function handleDELETE(req: NextRequest, { params }: RouteParams) {
  const auth = await requireProjectAuth(params, Role.MEMBER);
  if (auth.error) return auth.error;
  const { projectId, alertId } = auth.params;

  const result = await deleteAlert({
    actorUserId: auth.user.id,
    projectId,
    alertId,
    reason: await readDeleteReason(req),
    provenance: { transport: "ui" },
  });
  if (!result.ok) return errorResponse(result.error, result.status);
  return successResponse({ success: true });
}
export const GET = withImpersonationPolicy(handleGET);
export const PATCH = withImpersonationPolicy(handlePATCH);
export const DELETE = withImpersonationPolicy(handleDELETE);
