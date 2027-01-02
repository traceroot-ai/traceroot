import { prisma, isBillingEnabled, DETECTOR_RUN_QUOTAS, PlanType } from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import {
  captureDetectorReplayConfiguration,
  hashReplayConfiguration,
  hashReplayValue,
  parseReplayEvidence,
  replayAttemptId,
  DETECTOR_REPLAY_MAX_CASES,
} from "@traceroot/core/detector-replay";
import { requireProjectMember } from "./project-access";
import type { ServiceResult } from "./types";

export const isDetectorReplayEnabled = () => process.env.DETECTOR_REPLAY_ENABLED === "true";

interface ReplayIdentity {
  replay_id: string;
  status: string;
  configuration_hash: string;
  dataset_version_id: string;
}

function identity(run: {
  id: string;
  status: string;
  configurationHash: string;
  datasetVersionId: string;
}): ReplayIdentity {
  return {
    replay_id: run.id,
    status: run.status,
    configuration_hash: run.configurationHash,
    dataset_version_id: run.datasetVersionId,
  };
}

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Replaces only the replay portion of an hourly snapshot with authoritative live reservations. */
export function replayCapacityUsed(
  currentUsage: unknown,
  known: number,
  reservedOrUnknown: number,
): number {
  const usage = currentUsage as {
    detector?: { scansRun?: unknown; replayScansRun?: unknown };
  } | null;
  return (
    Math.max(0, counter(usage?.detector?.scansRun) - counter(usage?.detector?.replayScansRun)) +
    known +
    reservedOrUnknown
  );
}

/** Allocate immutable work; enqueue is a separate, repairable step in the public gateway. */
export async function requestDetectorReplay(input: {
  actorUserId: string;
  projectId: string;
  detectorId: string;
  datasetVersionId: string;
  idempotencyKey: string;
}): Promise<ServiceResult<ReplayIdentity>> {
  if (!isDetectorReplayEnabled()) {
    return { ok: false, status: 404, error: "Detector replay is not enabled" };
  }
  return prisma.$transaction(
    async (tx): Promise<ServiceResult<ReplayIdentity>> => {
      const access = await requireProjectMember(tx, input.projectId, input.actorUserId, {
        include: { workspace: { select: { billingPlan: true, currentUsage: true } } },
      });
      if (!access.ok) return access;
      // All admissions for one workspace serialize against the same real row.
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${access.workspaceId} FOR UPDATE`;
      const requestHash = hashReplayValue([input.detectorId, input.datasetVersionId]);
      const existing = await tx.detectorReplayRun.findUnique({
        where: {
          projectId_idempotencyKey: {
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return {
            ok: false,
            status: 409,
            error: "Idempotency key belongs to another replay request",
          };
        }
        return { ok: true, created: false, data: identity(existing) };
      }
      const detector = await tx.detector.findFirst({
        where: { id: input.detectorId, projectId: input.projectId, ...USER_DETECTOR_WHERE },
      });
      if (!detector) return { ok: false, status: 404, error: "Detector not found" };
      const version = await tx.datasetVersion.findFirst({
        where: { id: input.datasetVersionId, projectId: input.projectId },
        select: { id: true },
      });
      if (!version) return { ok: false, status: 404, error: "Dataset version not found" };
      const cases = await tx.testCase.findMany({
        where: { datasetVersionId: version.id, projectId: input.projectId },
        orderBy: { testCaseId: "asc" },
        take: DETECTOR_REPLAY_MAX_CASES + 1,
        // Expected labels and case metadata never cross into replay execution.
        select: { testCaseId: true, input: true, sourceTraceId: true },
      });
      if (!cases.length || cases.length > DETECTOR_REPLAY_MAX_CASES) {
        return {
          ok: false,
          status: 400,
          error: `Replay requires 1–${DETECTOR_REPLAY_MAX_CASES} cases`,
        };
      }
      if (cases.reduce((sum, c) => sum + c.input.length, 0) > 8_000_000) {
        return { ok: false, status: 400, error: "Frozen replay inputs exceed the batch limit" };
      }
      let configuration;
      try {
        configuration = captureDetectorReplayConfiguration({
          ...detector,
          outputSchema: Array.isArray(detector.outputSchema) ? detector.outputSchema : [],
        });
      } catch {
        return {
          ok: false,
          status: 400,
          error: "Replay supports only the native system OpenAI detector path",
        };
      }
      const evidence = cases.map((c) => parseReplayEvidence(c.input));
      const toReserve = evidence.filter((e) => e.ok).length;
      const [known, held, active] = await Promise.all([
        tx.detectorReplayUsage.count({
          where: {
            workspaceId: access.workspaceId,
            state: "known",
            OR: [{ completed: true }, { usedInference: true }],
          },
        }),
        tx.detectorReplayUsage.count({
          where: { workspaceId: access.workspaceId, state: { in: ["reserved", "unknown"] } },
        }),
        tx.detectorReplayRun.count({
          where: { workspaceId: access.workspaceId, status: { in: ["queued", "running"] } },
        }),
      ]);
      if (active >= 2)
        return {
          ok: false,
          status: 409,
          error: "Two replay batches are already active in this workspace",
        };
      if (
        isBillingEnabled() &&
        access.project.workspace.billingPlan === PlanType.FREE &&
        replayCapacityUsed(access.project.workspace.currentUsage, known, held) + toReserve >
          DETECTOR_RUN_QUOTAS.free.included
      ) {
        return { ok: false, status: 409, error: "Detector allowance is fully used or reserved" };
      }
      const run = await tx.detectorReplayRun.create({
        data: {
          projectId: input.projectId,
          workspaceId: access.workspaceId,
          detectorId: detector.id,
          detectorName: detector.name,
          datasetVersionId: version.id,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          configurationHash: hashReplayConfiguration(configuration),
          configuration,
          status: toReserve ? "queued" : "completed_with_errors",
          createdBy: input.actorUserId,
        },
      });
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        const parsed = evidence[i];
        const row = await tx.detectorReplayCase.create({
          data: {
            runId: run.id,
            projectId: input.projectId,
            testCaseId: c.testCaseId,
            sourceTraceId: parsed.ok ? parsed.evidence.trace_id : c.sourceTraceId,
            inputHash: parsed.ok ? parsed.inputHash : null,
            status: parsed.ok ? "queued" : "unavailable",
            error: parsed.ok ? null : parsed.error,
            completedAt: parsed.ok ? null : new Date(),
          },
        });
        await tx.detectorReplayUsage.create({
          data: {
            id: replayAttemptId(input.projectId, run.id, row.id),
            workspaceId: access.workspaceId,
            projectId: input.projectId,
            caseId: row.id,
            state: parsed.ok ? "reserved" : "released",
            usedInference: parsed.ok ? null : false,
            accountedAt: new Date(),
          },
        });
      }
      return { ok: true, created: true, data: identity(run) };
    },
    { timeout: 20_000 },
  );
}

/** Reads stay available when admissions are disabled, and never schedule work. */
export async function readDetectorReplay(input: {
  actorUserId: string;
  projectId: string;
  replayId: string;
  limit: number;
  cursor?: string | null;
}) {
  const access = await requireProjectMember(prisma, input.projectId, input.actorUserId);
  if (!access.ok) return access;
  const run = await prisma.detectorReplayRun.findFirst({
    where: { id: input.replayId, projectId: input.projectId },
  });
  if (!run) return { ok: false, status: 404, error: "Replay not found" } as const;
  const limit = Math.min(100, Math.max(1, input.limit));
  const rows = await prisma.detectorReplayCase.findMany({
    where: {
      runId: run.id,
      projectId: input.projectId,
      ...(input.cursor ? { id: { gt: input.cursor } } : {}),
    },
    orderBy: { id: "asc" },
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const usages = await prisma.detectorReplayUsage.findMany({
    where: { workspaceId: access.workspaceId, caseId: { in: page.map((r) => r.id) } },
  });
  const byCase = new Map(usages.map((u) => [u.caseId, u]));
  return {
    ok: true,
    created: false,
    data: {
      ...identity(run),
      detector_id: run.detectorId,
      cases: page.map((r) => {
        const usage = byCase.get(r.id);
        return {
          case_id: r.id,
          test_case_id: r.testCaseId,
          status: r.status,
          decision: r.decision,
          error: r.error,
          source_trace_id: r.sourceTraceId,
          usage: usage
            ? {
                state: usage.state,
                used_inference: usage.usedInference,
                input_tokens: usage.state === "known" ? usage.inputTokens : null,
                known_input_tokens: usage.inputTokens,
                output_tokens: usage.state === "known" ? usage.outputTokens : null,
                known_output_tokens: usage.outputTokens,
                cost: usage.state === "known" && usage.cost !== null ? Number(usage.cost) : null,
                known_cost_subtotal: usage.cost === null ? null : Number(usage.cost),
                model: usage.model,
                provider: usage.provider,
              }
            : null,
        };
      }),
      next_cursor: rows.length > limit ? page[page.length - 1].id : null,
    },
  } as const;
}
