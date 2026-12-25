import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  requiredId,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { saveTraceAsTestCase, TraceStoreUnavailable } from "@/lib/write-services/test-cases";

// Shape only: saveTraceAsTestCase owns the ranges (expected's length, the
// metadata's size) and their messages.
const bodySchema = z.object({
  ...projectEnvelopeShape,
  datasetId: requiredId("datasetId"),
  traceId: requiredId("traceId"),
  spanId: z.string().min(1, "spanId must not be empty").nullable().optional(),
  expected: z.string().nullable().optional(),
  metadata: z.unknown().optional(),
});

// POST /api/internal/write/test-cases — trusted-caller save of a trace span as a
// test case, for the public API and the in-app agent. Answers 200 whether the
// case is new or was already saved (`created`): the public proxy treats any
// other success status as an outage. The body is
// `{ created, testCase, dataset: { id, name }, datasetVersionId, versionNumber }`;
// `dataset.id` is the row id the dataset page is addressed by.
export async function POST(request: NextRequest) {
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  const { actorUserId, projectId, transport, agentSessionId, ...fields } = parsed.data;
  let result: Awaited<ReturnType<typeof saveTraceAsTestCase>>;
  try {
    result = await saveTraceAsTestCase({
      actorUserId,
      projectId,
      datasetId: fields.datasetId,
      traceId: fields.traceId,
      spanId: fields.spanId,
      expected: fields.expected,
      metadata: fields.metadata,
      provenance: provenanceOf({ transport, agentSessionId }),
    });
  } catch (err) {
    if (err instanceof TraceStoreUnavailable) {
      return serviceErrorResponse({
        status: 503,
        error: "The trace store is unavailable; please retry",
      });
    }
    throw err;
  }
  if (!result.ok) return serviceErrorResponse(result);
  return NextResponse.json({ created: result.created, ...result.data });
}
