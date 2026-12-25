import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma, Role, CreateTestCaseRequestSchema } from "@traceroot/core";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { appendTestCase, InvalidTestCaseInput } from "@/lib/eval/append-test-case";
import { DatasetNotFound, VersionConflict } from "@/lib/eval/versions";

type RouteParams = { params: Promise<{ projectId: string; datasetId: string }> };

// POST — save a trace/span (or a manual case) as a test case. Publishes a NEW
// dataset version so any run that pinned an earlier snapshot is untouched. If the
// same source span already exists in the current version, returns that case
// instead of silently duplicating it.
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { projectId, datasetId } = await params;
  const accessResult = await requireProjectAccess(authResult.user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }
  const parsed = CreateTestCaseRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse(parsed.error.issues[0].message, 400);
  const c = parsed.data;

  const dataset = await prisma.dataset.findFirst({
    where: { id: datasetId, projectId },
    select: { id: true, key: true, name: true },
  });
  if (!dataset) return errorResponse("Dataset not found", 404);

  try {
    // The helper derives the content-addressed case id, stores the values
    // JSON-encoded, and answers an existing case from the same source span
    // instead of silently duplicating it (checked inside the publish).
    const result = await appendTestCase({
      projectId,
      dataset,
      createdBy: authResult.user.email ?? null,
      note: "Added a test case from a trace",
      testCase: {
        input: c.input,
        expected: c.expected ?? null,
        metadata: (c.metadata ?? null) as Record<string, unknown> | null,
        review: c.review,
        captureReason: c.capture_reason,
        addedBy: authResult.user.email ?? null,
        source: {
          traceId: c.source_trace_id ?? null,
          spanId: c.source_span_id ?? null,
          spanName: c.source_span_name ?? null,
          spanKind: c.source_span_kind ?? null,
        },
      },
    });
    if (!result.created) {
      return successResponse({
        duplicate: true,
        testCaseId: result.testCase.testCaseId,
        versionId: result.versionId,
      });
    }
    return successResponse({ duplicate: false, ...result.published }, 201);
  } catch (err) {
    // A lone UTF-16 surrogate can't be canonicalized into a case id.
    if (err instanceof InvalidTestCaseInput) {
      return errorResponse("Input contains invalid Unicode", 400);
    }
    if (err instanceof DatasetNotFound) return errorResponse("Dataset not found", 404);
    // Another publish kept winning the pointer swap; ask the caller to retry
    // rather than surfacing the conflict as a 500.
    if (err instanceof VersionConflict) {
      return errorResponse("The dataset changed while saving; please retry", 409);
    }
    throw err;
  }
}
export const POST = withImpersonationPolicy(handlePOST);
