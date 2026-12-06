import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runToPublic } from "@traceroot/core/loops";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import {
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";
import { requestLoopRun } from "@/lib/write-services/loops";

type RouteParams = { params: Promise<{ id: string }> };

const bodySchema = z.object(projectEnvelopeShape);

// POST /api/internal/write/loops/[id]/runs — trusted-caller "Run now".
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!verifyInternalSecret(request)) {
    return serviceErrorResponse({ status: 401, error: "Unauthorized" });
  }
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  const { actorUserId, projectId, transport, agentSessionId } = parsed.data;
  const result = await requestLoopRun({
    actorUserId,
    projectId,
    loopId: id,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  return NextResponse.json({ created: true, run: runToPublic(result.data) });
}
