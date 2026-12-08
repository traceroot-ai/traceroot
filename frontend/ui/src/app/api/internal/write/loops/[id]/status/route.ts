import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { getPublicLoop } from "@traceroot/core/loops";
import { LOOP_DELETED_MID_WRITE } from "@traceroot/core/loops/pure";
import {
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  requiredId,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";
import { setLoopStatus } from "@/lib/write-services/loops";

type RouteParams = { params: Promise<{ id: string }> };

const bodySchema = z.object({ ...projectEnvelopeShape, status: requiredId("status") });

// PATCH /api/internal/write/loops/[id]/status — trusted-caller pause or resume.
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const { actorUserId, projectId, transport, agentSessionId, status } = parsed.data;
  // "paused_by_system" is the scheduler's verdict, not something a caller sets.
  const action = status === "active" ? "resume" : status === "paused" ? "pause" : null;
  if (!action) {
    return serviceErrorResponse({ status: 400, error: 'status must be "active" or "paused"' });
  }
  const result = await setLoopStatus({
    actorUserId,
    projectId,
    loopId: id,
    action,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  const loop = await getPublicLoop(prisma, projectId, id);
  if (!loop) return serviceErrorResponse({ status: 409, error: LOOP_DELETED_MID_WRITE });
  return NextResponse.json({ updated: true, changed: result.changed, loop });
}
