/**
 * Save a trace's span as a regression test case: the write behind the public
 * `create_test_case_from_trace` endpoint and the in-app agent's tool, both of
 * which reach it through the internal write route.
 *
 * The server copies the case: it reads the span's input from the trace store
 * itself, so a caller names a trace and never sends the text. The span's output
 * is never read, so it can never become `expected`; `expected` is only ever what
 * the caller gave. The case starts as `needs_review`.
 *
 * The save is idempotent on its source: the same (trace, span) saved again
 * answers the case already there (`created: false`), unless the caller now gives
 * a different expected output, which is a conflict a person resolves by editing
 * that case.
 */
import {
  EVAL_PAYLOAD_TEXT_MAX,
  PlanType,
  CreateTestCaseRequestSchema,
  prisma,
} from "@traceroot/core";
import { env } from "@/env";
import {
  appendTestCase,
  InvalidTestCaseInput,
  isLostPublishRace,
  type AppendTestCaseResult,
} from "@/lib/eval/append-test-case";
import { decodeJsonValue, displayJsonValue } from "@/lib/eval/json-value";
import { DatasetNotFound, resolvePublicDataset, type TestCaseSeed } from "@/lib/eval/versions";
import { isOutsideRetention } from "@/lib/server/retention";
import { parseAsUTC } from "@/lib/utils";
import { writeAudit } from "./audit";
import { requireProjectMember } from "./project-access";
import type { Provenance, ServiceResult } from "./types";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
/**
 * One budget for both trace-store reads. The public API's proxy gives this whole
 * write 10 s, so the reads stop in time to leave the publish room.
 */
const TRACE_READ_TIMEOUT_MS = 7_000;
const INPUT_PREVIEW_CHARS = 200;

export const DATASET_NOT_FOUND = "Dataset not found";
export const TRACE_NOT_FOUND = "Trace not found";
export const SPAN_NOT_IN_TRACE = "Span not found in this trace";
export const SPAN_NOT_FOUND = "Span not found";
export const NO_ROOT_SPAN =
  "This trace has no root span; pass a span ID to choose the span to save";
/** The same text as the run read's by-id gate (`lib/eval/run-read.ts`). */
export const OUTSIDE_RETENTION = "Data outside retention window";
export const SPAN_HAS_NO_INPUT = "The span has no input to save as a test case";
const MAX_CHARS = EVAL_PAYLOAD_TEXT_MAX.toLocaleString("en-US");
export const SPAN_INPUT_TOO_LONG = `The span input is over ${MAX_CHARS} characters, the most a test case holds`;
export const EXPECTED_TOO_LONG = `expected must be at most ${MAX_CHARS} characters`;
/** The same text as the web app's save route. */
export const DATASET_CHANGED = "The dataset changed while saving; please retry";

/** What the trace store could not answer, so the caller can say it is unavailable rather than wrong. */
export class TraceStoreUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceStoreUnavailable";
  }
}

/** The saved (or already saved) case, as the internal route answers it. */
export interface SavedTestCase {
  testCase: {
    testCaseId: string;
    /** The ID the public datasets API answers for the dataset. */
    datasetId: string;
    review: string;
    expectedSet: boolean;
    captureReason: string;
    sourceTraceId: string | null;
    sourceSpanId: string | null;
    sourceSpanName: string | null;
    sourceSpanKind: string | null;
    /** The first 200 characters of the case input. */
    inputPreview: string;
  };
  /**
   * The dataset row: the web app's dataset page is addressed by this `id`, which
   * differs from `testCase.datasetId` when the SDK named the dataset.
   */
  dataset: { id: string; name: string };
  /** On `created: false`, the dataset's current version, which holds the existing case. */
  datasetVersionId: string;
  versionNumber: number;
}

/** The version note names the channel the save came over; the web app keeps its own note. */
const VERSION_NOTE: Record<Provenance["transport"], string> = {
  "public-api": "Added a test case from a trace (public API)",
  agent: "Added a test case from a trace (in-app agent)",
  ui: "Added a test case from a trace",
};

type Refusal = { ok: false; status: 400 | 403 | 404 | 409; error: string };
const refuse = (status: Refusal["status"], error: string): Refusal => ({
  ok: false,
  status,
  error,
});

export async function saveTraceAsTestCase(input: {
  actorUserId: string;
  projectId: string;
  /** The dataset's client ID or row ID (`resolvePublicDataset`). */
  datasetId: string;
  traceId: string;
  /** Default: the trace's root span. */
  spanId?: string | null;
  expected?: string | null;
  metadata?: unknown;
  provenance: Provenance;
}): Promise<ServiceResult<SavedTestCase>> {
  const access = await requireProjectMember(prisma, input.projectId, input.actorUserId, {
    include: { workspace: { select: { billingPlan: true } } },
  });
  if (!access.ok) return access;

  // A blank answer is no answer, as the dataset editor stores it; any other
  // value is kept exactly as the caller typed it.
  const expected = input.expected?.trim() ? input.expected : null;
  if (expected !== null && expected.length > EVAL_PAYLOAD_TEXT_MAX) {
    return refuse(400, EXPECTED_TOO_LONG);
  }
  // The web app's save contract for case metadata: an object, size-capped.
  const metadata = CreateTestCaseRequestSchema.shape.metadata.safeParse(input.metadata);
  if (!metadata.success) return refuse(400, metadata.error.issues[0].message);

  const dataset = await resolvePublicDataset(prisma, input.projectId, input.datasetId);
  if (!dataset) return refuse(404, DATASET_NOT_FOUND);
  const publicDatasetId = dataset.clientDatasetId ?? dataset.id;
  const datasetRow = { id: dataset.id, name: dataset.name };

  // URL parsers normalize standalone dot segments even after percent-encoding,
  // so such an id would read a different path. It cannot name a trace or span.
  if (isDotSegment(input.traceId)) return refuse(404, TRACE_NOT_FOUND);
  const signal = AbortSignal.timeout(TRACE_READ_TIMEOUT_MS);
  const trace = await readTrace(input.projectId, input.traceId, input.actorUserId, signal);
  if (!trace) return refuse(404, TRACE_NOT_FOUND);

  // The internal secret reads the store as an enterprise caller and skips its
  // retention gate, so the window is enforced here, on the plan of the
  // workspace that owns the project, read with the project above. A missing
  // workspace or plan fails closed to FREE, as the run read does.
  const plan = access.project.workspace?.billingPlan || PlanType.FREE;
  if (isOutsideRetention(plan, trace.startTime)) {
    return refuse(403, OUTSIDE_RETENTION);
  }

  const span = pickSpan(trace.spans, input.spanId ?? null);
  if (!span.ok) return span;
  const io = await readSpanInput(input, span.span.span_id, signal);
  if (io === null) return refuse(404, SPAN_NOT_FOUND);
  if (!io.input) return refuse(400, SPAN_HAS_NO_INPUT);
  if (io.input.length > EVAL_PAYLOAD_TEXT_MAX) return refuse(400, SPAN_INPUT_TOO_LONG);

  const actor = await prisma.user.findUnique({
    where: { id: input.actorUserId },
    select: { email: true },
  });
  const actorEmail = actor?.email ?? null;

  const append = () =>
    appendTestCase({
      projectId: input.projectId,
      dataset,
      createdBy: actorEmail,
      note: VERSION_NOTE[input.provenance.transport],
      testCase: {
        // As given: the span's input text, not reformatted.
        input: io.input!,
        expected,
        metadata: metadata.data ?? null,
        review: "needs_review",
        captureReason: "manual",
        addedBy: actorEmail,
        source: {
          traceId: input.traceId,
          spanId: span.span.span_id,
          spanName: span.span.name,
          spanKind: span.span.span_kind,
        },
      },
    });

  let result: AppendTestCaseResult;
  try {
    try {
      result = await append();
    } catch (err) {
      if (!isLostPublishRace(err)) throw err;
      // One retry. If the publish that won was a save of this same source, the
      // retry's dedupe finds its case and answers it.
      result = await append();
    }
  } catch (err) {
    if (err instanceof InvalidTestCaseInput) return refuse(400, err.message);
    if (err instanceof DatasetNotFound) return refuse(404, DATASET_NOT_FOUND);
    if (isLostPublishRace(err)) return refuse(409, DATASET_CHANGED);
    throw err;
  }

  if (!result.created) {
    const existing = result.testCase;
    if (expected !== null && decodeJsonValue(existing.expected) !== expected) {
      return refuse(
        409,
        `This span is already saved as test case ${existing.testCaseId} with a different ` +
          "expected output; edit that case to change it",
      );
    }
    const version = await prisma.datasetVersion.findUnique({
      where: { id: result.versionId },
      select: { versionNumber: true },
    });
    return {
      ok: true,
      created: false,
      data: {
        testCase: summarize(existing, publicDatasetId),
        dataset: datasetRow,
        datasetVersionId: result.versionId,
        versionNumber: version?.versionNumber ?? 0,
      },
    };
  }

  const data: SavedTestCase = {
    testCase: summarize(result.testCase, publicDatasetId),
    dataset: datasetRow,
    datasetVersionId: result.published.versionId,
    versionNumber: result.published.versionNumber,
  };
  await writeAudit(prisma, {
    actorUserId: input.actorUserId,
    operation: "create_test_case",
    resourceType: "test_case",
    resourceId: data.testCase.testCaseId,
    workspaceId: access.workspaceId,
    projectId: input.projectId,
    summary: {
      datasetId: publicDatasetId,
      datasetVersionId: data.datasetVersionId,
      versionNumber: data.versionNumber,
      sourceTraceId: data.testCase.sourceTraceId,
      sourceSpanId: data.testCase.sourceSpanId,
      expectedSet: data.testCase.expectedSet,
    },
    transport: input.provenance.transport,
    agentSessionId: input.provenance.agentSessionId ?? null,
  });
  return { ok: true, created: true, data };
}

function summarize(c: TestCaseSeed, datasetId: string): SavedTestCase["testCase"] {
  return {
    testCaseId: c.testCaseId,
    datasetId,
    review: c.review,
    expectedSet: c.expected !== null,
    captureReason: c.captureReason,
    sourceTraceId: c.sourceTraceId,
    sourceSpanId: c.sourceSpanId,
    sourceSpanName: c.sourceSpanName,
    sourceSpanKind: c.sourceSpanKind,
    inputPreview: preview(displayJsonValue(c.input)),
  };
}

/** The first characters of `text`, never ending on half a surrogate pair. */
function preview(text: string): string {
  if (text.length <= INPUT_PREVIEW_CHARS) return text;
  const cut = text.slice(0, INPUT_PREVIEW_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function isDotSegment(id: string): boolean {
  return id === "." || id === "..";
}

/** A span skeleton as the trace read answers it: the fields the save uses. */
type SkeletonSpan = {
  span_id: string;
  parent_span_id: string | null;
  name: string;
  span_kind: string;
};

function isSkeletonSpan(value: unknown): value is SkeletonSpan {
  if (typeof value !== "object" || value === null) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.span_id === "string" &&
    (s.parent_span_id === null || typeof s.parent_span_id === "string") &&
    typeof s.name === "string" &&
    typeof s.span_kind === "string"
  );
}

/** The named span, or the root: the first span with no parent, as the web app's save drawer picks it. */
function pickSpan(
  spans: SkeletonSpan[],
  spanId: string | null,
): { ok: true; span: SkeletonSpan } | Refusal {
  const span = spanId
    ? spans.find((s) => s.span_id === spanId)
    : spans.find((s) => !s.parent_span_id);
  if (span) return { ok: true, span };
  return refuse(404, spanId ? SPAN_NOT_IN_TRACE : NO_ROOT_SPAN);
}

/**
 * The project-scoped trace reads, as the web app's other server-side reads make
 * them: the internal secret, here on behalf of the actor. The secret is not
 * scoped to a project, so the path's project is the one the membership check
 * above already resolved. Null is the store's 404. A success that is not a JSON
 * object is the store's fault, never the caller's.
 */
async function readBackend(
  path: string,
  actorUserId: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await fetch(`${BACKEND_URL}${path}`, {
      headers: { "X-Internal-Secret": env.INTERNAL_API_SECRET, "x-user-id": actorUserId },
      cache: "no-store",
      signal,
    });
  } catch {
    throw new TraceStoreUnavailable("The trace store could not be reached");
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new TraceStoreUnavailable(`The trace store answered ${response.status}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TraceStoreUnavailable("The trace store answered malformed JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new TraceStoreUnavailable("The trace store answered something other than an object");
  }
  return body as Record<string, unknown>;
}

/** The trace's start time and span skeletons (customer traffic only, the read's default), or null when it has none. */
async function readTrace(
  projectId: string,
  traceId: string,
  actorUserId: string,
  signal: AbortSignal,
): Promise<{ startTime: Date; spans: SkeletonSpan[] } | null> {
  const body = await readBackend(
    `/api/v1/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`,
    actorUserId,
    signal,
  );
  if (body === null) return null;
  // The store writes UTC timestamps without an offset; read as local time they
  // would move the retention cutoff by the server's offset.
  const startTime =
    typeof body.trace_start_time === "string" ? parseAsUTC(body.trace_start_time) : null;
  // The read always carries both, and every span in its skeleton shape; without
  // them the retention gate and the span pick cannot be applied.
  if (
    !startTime ||
    Number.isNaN(startTime.getTime()) ||
    !Array.isArray(body.spans) ||
    !body.spans.every(isSkeletonSpan)
  ) {
    throw new TraceStoreUnavailable("The trace store answered an unexpected trace shape");
  }
  return { startTime, spans: body.spans };
}

/**
 * The span's input text (output is never read), or null when the store has no such span.
 * Customer traffic only, like the trace read the span was picked from: unscoped, a
 * newer row an internal (detector or agent) trace stored under the same span ID
 * would supply the input instead.
 */
async function readSpanInput(
  target: { projectId: string; traceId: string; actorUserId: string },
  spanId: string,
  signal: AbortSignal,
): Promise<{ input: string | null } | null> {
  const body = await readBackend(
    `/api/v1/projects/${encodeURIComponent(target.projectId)}/traces/` +
      `${encodeURIComponent(target.traceId)}/spans/${encodeURIComponent(spanId)}/io` +
      "?customer_only=true",
    target.actorUserId,
    signal,
  );
  if (body === null) return null;
  // A string, or null or absent for a span with no input; anything else is the
  // store's fault, not a span the caller chose badly.
  const input = body.input ?? null;
  if (input === null || typeof input === "string") return { input };
  throw new TraceStoreUnavailable("The trace store answered an unexpected span input");
}
