import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma, Role } from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { env } from "@/env";
import { withWorkspaceRateLimit } from "@/lib/workspace-rate-limit";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const INTERNAL_API_SECRET = env.INTERNAL_API_SECRET || "";

// Must match MAX_BACKFILL_TRACES in rest/routers/internal/detectors.py. The
// browser collects the range in pages of at most this size, so a request that
// breaks the cap came from somewhere other than the UI.
const MAX_BACKFILL_TRACES = 200;

const backfillSchema = z.object({
  traceIds: z.array(z.string().trim().min(1).max(256)).min(1).max(MAX_BACKFILL_TRACES),
  // Idempotency key for one user action. Replaying the same request adds no
  // jobs, so a retried fetch cannot enqueue a second paid batch.
  batchId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, "batchId must be URL-safe"),
});

type RouteParams = { params: Promise<{ projectId: string; detectorId: string }> };

// POST /api/projects/[projectId]/detectors/[detectorId]/backfill
// Queues one detector over a bounded set of existing traces. The caller resolves
// the date range through the trace list and sends the ids, so this route never
// runs an unbounded ClickHouse scan of its own.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId, detectorId } = await params;
  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;

  // Only a user detector can be backfilled; a loop's hidden detector 404s here,
  // as it does on the detector route.
  const detector = await prisma.detector.findFirst({
    where: { id: detectorId, projectId, ...USER_DETECTOR_WHERE },
    select: { id: true },
  });
  if (!detector) return errorResponse("Detector not found", 404);

  const body = backfillSchema.safeParse(await req.json().catch(() => undefined));
  if (!body.success) {
    return errorResponse(
      `traceIds must contain between 1 and ${MAX_BACKFILL_TRACES} ids and batchId is required`,
      400,
    );
  }

  // Backfill queues up to 200 paid evaluations per request. Charge it to the
  // workspace write budget so a member cannot loop fresh batch ids and generate
  // unbounded inference cost.
  return withWorkspaceRateLimit(accessResult.project.workspaceId, async () => {
    let response: Response;
    try {
      response = await fetch(`${BACKEND_URL}/api/v1/internal/detector-runs/backfill`, {
        method: "POST",
        headers: {
          "X-Internal-Secret": INTERNAL_API_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          projectId,
          detectorId,
          traceIds: body.data.traceIds,
          batchId: body.data.batchId,
        }),
      });
    } catch (err) {
      console.error("[detector backfill] fetch error:", err);
      return errorResponse("Failed to reach backend", 502);
    }

    if (!response.ok) {
      // The backend's only 404 is "detector not enabled", which the UI shows as
      // a stale-page message rather than a generic failure.
      if (response.status === 404) return errorResponse("Detector not found", 404);
      return errorResponse("Backfill failed", 502);
    }

    const data = (await response.json()) as { queued?: unknown };
    return successResponse({ queued: typeof data.queued === "number" ? data.queued : 0 });
  });
}

export const POST = withImpersonationPolicy(handlePOST);
