import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { getPublicLoop } from "@traceroot/core/loops";
import { LOOP_DELETED_MID_WRITE } from "@traceroot/core/loops/pure";
import {
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";
import { createLoop } from "@/lib/write-services/loops";

// Envelope only; createLoop validates the fields.
const bodySchema = z.object(projectEnvelopeShape);

// POST /api/internal/write/loops — trusted-caller create.
export async function POST(request: NextRequest) {
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const { actorUserId, projectId, transport, agentSessionId } = parsed.data;
  const result = await createLoop({
    actorUserId,
    projectId,
    body: parsed.raw,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  const loop = await getPublicLoop(prisma, projectId, result.data.id);
  if (!loop) return serviceErrorResponse({ status: 409, error: LOOP_DELETED_MID_WRITE });
  return NextResponse.json({ created: true, loop });
}
