import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma, Role, CreateTestCaseRequestSchema } from "@traceroot/core";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import {
  publishDatasetVersion,
  canonicalJson,
  DatasetNotFound,
  VersionConflict,
} from "@/lib/eval/versions";
import { nextCaseId, resolveDatasetKey, LoneSurrogateError } from "@/lib/eval/case-id";
import { encodeJsonValue } from "@/lib/eval/json-value";

type RouteParams = { params: Promise<{ projectId: string; datasetId: string }> };

class SpanAlreadyCaptured extends Error {
  constructor(
    readonly testCaseId: string,
    readonly versionId: string,
  ) {
    super("Span already captured");
  }
}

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
    select: { id: true, currentVersionId: true, key: true, name: true },
  });
  if (!dataset) return errorResponse("Dataset not found", 404);

  // The pre-image the case id is hashed from — the dataset's stable key (see resolveDatasetKey).
  const datasetKey = resolveDatasetKey(dataset);

  // Explicit duplicate handling: same source span already in the current version.
  const checkedVersionId = dataset.currentVersionId;
  const source =
    c.source_trace_id && c.source_span_id
      ? { sourceTraceId: c.source_trace_id, sourceSpanId: c.source_span_id }
      : null;
  if (checkedVersionId && source) {
    const dup = await prisma.testCase.findFirst({
      where: { datasetVersionId: checkedVersionId, ...source },
      select: { testCaseId: true },
    });
    if (dup) {
      return successResponse({
        duplicate: true,
        testCaseId: dup.testCaseId,
        versionId: checkedVersionId,
      });
    }
  }

  // Stored JSON-ENCODED, the one on-disk encoding for these columns (the public
  // publish path and the pull path agree on it). Written raw, a case authored here
  // as the text "123" would come back from the public API as the number 123 — a type
  // change inside a snapshot a run scores against.
  const encodedInput = encodeJsonValue(c.input);
  // The canonical-JSON of the case's input is what the id is hashed from. `c.input` is
  // already the native value (a genuine string), so canonicalize it directly instead of
  // round-tripping through encode/decode. A lone UTF-16 surrogate can't be canonicalized;
  // reject it as a 400 here rather than letting it throw an uncaught 500 (this runs before
  // the publish try below).
  let canonicalInput: string;
  try {
    canonicalInput = canonicalJson(c.input);
  } catch (e) {
    if (e instanceof LoneSurrogateError) {
      return errorResponse("Input contains invalid Unicode", 400);
    }
    throw e;
  }
  try {
    const result = await publishDatasetVersion({
      datasetId,
      projectId,
      createdBy: authResult.user.email ?? null,
      note: "Added a test case from a trace",
      transform: (current, versionId) => {
        // A save can land between the duplicate lookup and this transaction,
        // including the first save to a dataset that had no version yet.
        if (source && versionId && versionId !== checkedVersionId) {
          const captured = current.find(
            (seed) =>
              seed.sourceTraceId === source.sourceTraceId &&
              seed.sourceSpanId === source.sourceSpanId,
          );
          if (captured) throw new SpanAlreadyCaptured(captured.testCaseId, versionId);
        }

        // CONTENT-addressed id (parity with the SDK's `stableCaseId`): the same input
        // authored in the UI and pushed from the SDK under the same dataset key converge
        // on one `tc_` id, so re-publishing matches (upsert on id) instead of duplicating.
        // `occurrence` disambiguates duplicate inputs — the first slot whose id is still
        // free, mirroring the SDK so a gap left by a delete never re-mints a live id.
        const { testCaseId } = nextCaseId(current, datasetKey, canonicalInput);
        return {
          focusTestCaseId: testCaseId,
          cases: [
            ...current,
            {
              testCaseId,
              input: encodedInput,
              expected:
                c.expected === null || c.expected === undefined
                  ? null
                  : encodeJsonValue(c.expected),
              metadata: (c.metadata ?? null) as Record<string, unknown> | null,
              review: c.review,
              captureReason: c.capture_reason,
              sourceTraceId: c.source_trace_id ?? null,
              sourceSpanId: c.source_span_id ?? null,
              sourceSpanName: c.source_span_name ?? null,
              sourceSpanKind: c.source_span_kind ?? null,
              addedBy: authResult.user.email ?? null,
            },
          ],
        };
      },
    });
    return successResponse({ duplicate: false, ...result }, 201);
  } catch (err) {
    if (err instanceof SpanAlreadyCaptured) {
      return successResponse({
        duplicate: true,
        testCaseId: err.testCaseId,
        versionId: err.versionId,
      });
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
