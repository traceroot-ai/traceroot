import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { getLoopSummary, loopToPublic } from "@traceroot/core/loops";
import { verifyInternalSecret } from "@/lib/auth-helpers";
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

// Shape only; updateLoop validates the fields. Status has its own route.
const patchSchema = z.object({
  ...projectEnvelopeShape,
  name: z.unknown().optional(),
  instructions: z.unknown().optional(),
  schedule: z.unknown().optional(),
  dryRun: z.unknown().optional(),
  lookbackHours: z.unknown().optional(),
  model: z.unknown().optional(),
  provider: z.unknown().optional(),
  source: z.unknown().optional(),
});

// The internal DELETE carries its envelope and reason as a JSON body.
const deleteSchema = z.object({ ...projectEnvelopeShape, reason: requiredId("reason") });

// PATCH /api/internal/write/loops/[id] — trusted-caller partial update.
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!verifyInternalSecret(request)) {
    return serviceErrorResponse({ status: 401, error: "Unauthorized" });
  }
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const parsed = await parseInternalWrite(request, patchSchema);
  if (!parsed.ok) return parsed.response;
  const { actorUserId, projectId, transport, agentSessionId, ...patch } = parsed.data;
  const result = await updateLoop({
    actorUserId,
    projectId,
    loopId: id,
    patch,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  const loop = await getLoopSummary(prisma, projectId, id);
  if (!loop) return serviceErrorResponse({ status: 404, error: "Loop not found" });
  return NextResponse.json({ updated: true, changed: result.changed, loop: loopToPublic(loop) });
}

// DELETE /api/internal/write/loops/[id] — trusted-caller delete.
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!verifyInternalSecret(request)) {
    return serviceErrorResponse({ status: 401, error: "Unauthorized" });
  }
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const parsed = await parseInternalWrite(request, deleteSchema);
  if (!parsed.ok) return parsed.response;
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
