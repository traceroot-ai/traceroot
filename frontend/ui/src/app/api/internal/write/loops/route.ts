import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { getLoopSummary, loopToPublic } from "@traceroot/core/loops";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import {
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";
import { createLoop } from "@/lib/write-services/loops";

// Shape only; createLoop validates the fields.
const bodySchema = z.object({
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

// POST /api/internal/write/loops — trusted-caller create.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return serviceErrorResponse({ status: 401, error: "Unauthorized" });
  }
  if (!isLoopsEnabled()) return serviceErrorResponse({ status: 404, error: LOOPS_DISABLED });
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  const { actorUserId, projectId, transport, agentSessionId, ...body } = parsed.data;
  const result = await createLoop({
    actorUserId,
    projectId,
    body,
    provenance: provenanceOf({ transport, agentSessionId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  const loop = await getLoopSummary(prisma, projectId, result.data.id);
  if (!loop) return serviceErrorResponse({ status: 404, error: "Loop not found" });
  return NextResponse.json({ created: true, loop: loopToPublic(loop) });
}
