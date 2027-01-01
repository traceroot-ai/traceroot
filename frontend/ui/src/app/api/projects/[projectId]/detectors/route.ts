import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { prisma, Role, detectorModelProblem, listWorkspaceModels } from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import { isPrismaKnownError } from "@/lib/eval/prisma-errors";
import { captureDetectorCreated } from "@/lib/detector-created-event";
import { validateOutputSchema } from "@/features/detectors/output-schema";
import { DEFAULT_DETECTOR_SAMPLE_RATE } from "@/features/detectors/templates";
import { validateTriggerConditions } from "@/features/detectors/trigger-fields";
import { resolveDetectorType } from "@/features/detectors/detector-type";
import {
  requireAuth,
  requireProjectAccess,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";

type RouteParams = { params: Promise<{ projectId: string }> };

// GET /api/projects/[projectId]/detectors - List detectors for the project.
// Supports `search_query` (substring on name/template/prompt), `page`, `limit`.
// Returns `{ data, meta }` to match the rest of the list endpoints.
async function handleGET(req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId } = await params;
  const accessResult = await requireProjectAccess(user.id, projectId);
  if (accessResult.error) return accessResult.error;

  const { searchParams } = req.nextUrl;
  const rawLimit = parseInt(searchParams.get("limit") ?? "50", 10);
  const rawPage = parseInt(searchParams.get("page") ?? "0", 10);
  const limit = isNaN(rawLimit) ? 50 : Math.min(Math.max(rawLimit, 1), 200);
  const page = isNaN(rawPage) ? 0 : Math.max(rawPage, 0);
  const searchQuery = searchParams.get("search_query")?.trim() || null;

  // A Loop's hidden detector is not a detector the user manages.
  const where = searchQuery
    ? {
        projectId,
        ...USER_DETECTOR_WHERE,
        OR: [
          { name: { contains: searchQuery, mode: "insensitive" as const } },
          { template: { contains: searchQuery, mode: "insensitive" as const } },
          { prompt: { contains: searchQuery, mode: "insensitive" as const } },
        ],
      }
    : { projectId, ...USER_DETECTOR_WHERE };

  const [data, total] = await prisma.$transaction([
    prisma.detector.findMany({
      where,
      include: { trigger: true },
      orderBy: { createTime: "asc" },
      skip: page * limit,
      take: limit,
    }),
    prisma.detector.count({ where }),
  ]);

  return successResponse({ data, meta: { page, limit, total } });
}

// POST /api/projects/[projectId]/detectors - Create a new detector
async function handlePOST(req: NextRequest, { params }: RouteParams) {
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const { projectId } = await params;
  const accessResult = await requireProjectAccess(user.id, projectId, Role.MEMBER);
  if (accessResult.error) return accessResult.error;
  const { workspaceId } = accessResult.project;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  // `null` is valid JSON but not destructure-friendly. Reject explicitly.
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse("Body must be a JSON object", 400);
  }

  const {
    name,
    template,
    prompt,
    outputSchema,
    sampleRate,
    enabled,
    triggerConditions,
    detectionModel,
    detectionProvider,
    detectionSource,
    enableRca,
    enableSignals,
    type,
    ruleConfig,
  } = body as Record<string, unknown>;

  // Required fields must be non-empty strings (trim catches whitespace-only).
  if (typeof name !== "string" || name.trim().length === 0) {
    return errorResponse("name must be a non-empty string", 400);
  }
  if (typeof template !== "string" || template.trim().length === 0) {
    return errorResponse("template must be a non-empty string", 400);
  }
  // The type rules the write service applies: a rule detector takes a
  // ruleConfig and no model fields, an LLM detector the reverse.
  const kind = resolveDetectorType({
    template,
    type,
    ruleConfig,
    outputSchema,
    detectionModel,
    detectionProvider,
    detectionSource,
  });
  if (!kind.ok) return errorResponse(kind.error, 400);
  // A rule detector has no instructions; an LLM detector must have them.
  if (kind.type === "rule") {
    if (prompt !== undefined && typeof prompt !== "string") {
      return errorResponse("prompt must be a string", 400);
    }
  } else if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return errorResponse("prompt must be a non-empty string", 400);
  }
  const resolvedPrompt = typeof prompt === "string" ? prompt : "";

  // Validate sampleRate (integer 0-100). Fall back to the default only when
  // omitted — kept light so new detectors don't run an LLM call on every trace.
  let resolvedSampleRate: number = DEFAULT_DETECTOR_SAMPLE_RATE;
  if (sampleRate !== undefined) {
    if (
      typeof sampleRate !== "number" ||
      !Number.isInteger(sampleRate) ||
      sampleRate < 0 ||
      sampleRate > 100
    ) {
      return errorResponse("sampleRate must be an integer between 0 and 100", 400);
    }
    resolvedSampleRate = sampleRate;
  }

  // Validate triggerConditions against the trigger-field registry — an
  // unknown field or operator would be stored fine but never match at
  // evaluation time, silently disabling the detector.
  if (triggerConditions !== undefined) {
    const conditionsError = validateTriggerConditions(triggerConditions);
    if (conditionsError) return errorResponse(conditionsError, 400);
  }
  // Validated against the types the detection worker builds, as the write
  // service does: an unknown type or a repeated name would be stored and then
  // screened wrong.
  if (outputSchema !== undefined) {
    const schemaError = validateOutputSchema(outputSchema);
    if (schemaError) return errorResponse(schemaError, 400);
  }

  // detectionSource: only "system" / "byok" / null are valid. Reject anything
  // else with 400 so a typo (e.g. "syetm") doesn't silently store null and
  // produce a misconfigured detector.
  let sourceStr: "system" | "byok" | null = null;
  if (detectionSource !== undefined && detectionSource !== null) {
    if (detectionSource !== "system" && detectionSource !== "byok") {
      return errorResponse(`detectionSource must be "system" or "byok"`, 400);
    }
    sourceStr = detectionSource;
  }
  const resolvedModel =
    typeof detectionModel === "string" && detectionModel ? detectionModel : null;
  const resolvedProvider =
    typeof detectionProvider === "string" && detectionProvider ? detectionProvider : null;
  // The same check the write service makes: a model the workspace cannot run
  // is refused here rather than on the detector's first evaluation. The
  // picker only offers listed models, so this guards a hand-built request.
  if (kind.type === "llm" && (resolvedModel || sourceStr === "byok")) {
    const problem = detectorModelProblem(
      {
        detectionSource: sourceStr,
        detectionModel: resolvedModel,
        detectionProvider: resolvedProvider,
      },
      await listWorkspaceModels(workspaceId),
    );
    if (problem !== null) return errorResponse(problem, 400);
  }

  // enableRca: optional boolean, defaults true (Automatic RCA, as the UI's
  // create form starts). Reject non-booleans so "false"/0 can't silently coerce.
  if (enableRca !== undefined && typeof enableRca !== "boolean") {
    return errorResponse("enableRca must be a boolean", 400);
  }
  const resolvedEnableRca = enableRca ?? true;

  // enableSignals: optional boolean, defaults true (group hits into signals).
  if (enableSignals !== undefined && typeof enableSignals !== "boolean") {
    return errorResponse("enableSignals must be a boolean", 400);
  }
  const resolvedEnableSignals = enableSignals ?? true;

  // enabled: optional boolean. Defaults to true, but a detector created at 0%
  // sampling should not show as "enabled but never fires" — fall back to
  // sampleRate > 0 so a 0% rate creates a paused detector.
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return errorResponse("enabled must be a boolean", 400);
  }
  const resolvedEnabled = enabled ?? resolvedSampleRate > 0;

  // No duplicate-name pre-check: uq_detector_project_name is the check, and
  // the only race-free one.
  let detector;
  try {
    detector = await prisma.detector.create({
      data: {
        projectId,
        name,
        template,
        type: kind.type,
        prompt: resolvedPrompt,
        ...(kind.type === "rule" ? { ruleConfig: kind.ruleConfig as object } : {}),
        outputSchema: (outputSchema as object) ?? [],
        sampleRate: resolvedSampleRate,
        enabled: resolvedEnabled,
        enableRca: resolvedEnableRca,
        enableSignals: resolvedEnableSignals,
        detectionModel: resolvedModel,
        detectionProvider: resolvedProvider,
        detectionSource: sourceStr,
        trigger: {
          create: {
            conditions: (triggerConditions as object) ?? [],
          },
        },
      },
      include: { trigger: true },
    });
  } catch (e) {
    if (!isPrismaKnownError(e, "P2002")) throw e;
    return errorResponse("A detector with this name already exists", 409);
  }

  captureDetectorCreated(user.id, "ui", {
    projectId,
    workspaceId,
    template,
    type: kind.type,
    prompt: resolvedPrompt,
    detectionSource: sourceStr,
    detectionModel: resolvedModel,
    triggerConditions,
    sampleRate: resolvedSampleRate,
    enabled: resolvedEnabled,
    enableRca: resolvedEnableRca,
    enableSignals: resolvedEnableSignals,
  });

  return successResponse({ detector }, 201);
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
