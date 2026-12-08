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
import { deleteLoop, updateLoop } from "@/lib/write-services/loops";

type RouteParams = { params: Promise<{ id: string }> };

// Envelope only; updateLoop validates the fields. Status has its own route.
const patchSchema = z.object(projectEnvelopeShape);

// The internal DELETE carries its envelope and reason as a JSON body.
const deleteSchema = z.object({ ...projectEnvelopeShape, reason: requiredId("reason") });

// PATCH /api/internal/write/loops/[id] — trusted-caller partial update.
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const parsed = await parseInternalWrite(request, patchSchema);
  if (!parsed.ok) return parsed.response;
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const { actorUserId, projectId, transport, agentSessionId } = parsed.data;
  const result = await updateLoop({
    actorUserId,
    projectId,
    loopId: id,
    patch: parsed.raw,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  const loop = await getPublicLoop(prisma, projectId, id);
  if (!loop) return serviceErrorResponse({ status: 409, error: LOOP_DELETED_MID_WRITE });
  return NextResponse.json({ updated: true, changed: result.changed, loop });
}

// DELETE /api/internal/write/loops/[id] — trusted-caller delete.
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const parsed = await parseInternalWrite(request, deleteSchema);
  if (!parsed.ok) return parsed.response;
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const { actorUserId, projectId, transport, agentSessionId, reason } = parsed.data;
  const result = await deleteLoop({
    actorUserId,
    projectId,
    loopId: id,
    reason,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  return NextResponse.json({ deleted: true, reason: result.reason, loop: result.data });
}
