/**
 * Detector writes for every surface: the public API proxy, the agent binding
 * and the web app's cookie routes all land here.
 *
 * `updateDetector` is PATCH semantics: a field the caller leaves out is
 * untouched, an explicit null clears the detection fields, which are the
 * nullable ones. It reads the row, diffs the patch against it and writes only
 * when something differs. A future `replaceDetector` (PUT) would validate a
 * full body with the create schema and call the same diff-and-write core; the
 * core is shared on purpose.
 */
import type { Detector, DetectorTrigger } from "@prisma/client";
import {
  prisma,
  Role,
  hasMinRole,
  detectorModelProblem,
  listWorkspaceModels,
} from "@traceroot/core";
import { USER_DETECTOR_WHERE } from "@traceroot/core/detectors";
import { z } from "zod";
import { isNameCollision, isPrismaKnownError } from "@/lib/eval/prisma-errors";
import { captureDetectorCreated, type CreatedDetector } from "@/lib/detector-created-event";
import {
  DEFAULT_DETECTOR_SAMPLE_RATE,
  DETECTOR_TEMPLATES,
  getTemplate,
  templateType,
} from "@/features/detectors/templates";
import { validateOutputSchema } from "@/features/detectors/output-schema";
import { validateTriggerConditions } from "@/features/detectors/trigger-fields";
import { detectorPatchTypeProblem, resolveDetectorType } from "@/features/detectors/detector-type";
import { writeAudit, type AuditEntry } from "./audit";
import { requireProjectMember } from "./project-access";
import type { DeleteResult, EditOutcome, Provenance, ServiceResult, UpdateResult } from "./types";
import { NO_FIELDS_MESSAGE, definedKeys, diffPatch, validateDeleteReason } from "./update-support";

export interface DetectorCreated {
  id: string;
  name: string;
  projectId: string;
  enabled: boolean;
  sampleRate: number;
}

const nonEmptyString = (field: string) => {
  const message = `${field} must be a non-empty string`;
  return z.string(message).refine((value) => value.trim().length > 0, message);
};

const sampleRateMessage = "sampleRate must be an integer between 0 and 100";

const sampleRateSchema = z
  .number(sampleRateMessage)
  .int(sampleRateMessage)
  .min(0, sampleRateMessage)
  .max(100, sampleRateMessage);

// Validated against the trigger-field registry — an unknown field or
// operator would be stored fine but never match at evaluation time,
// silently disabling the detector.
// .optional(): zod 4.4+ rejects a missing key on a bare z.unknown() field.
const triggerConditionsSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (value === undefined) return;
    const error = validateTriggerConditions(value);
    if (error) ctx.addIssue({ code: "custom", message: error });
  })
  .optional();

// Validated against the types the detection worker builds: an unknown type
// would be screened as a string and a repeated name would keep only the last
// declaration, so both are refused here rather than stored.
const outputSchemaSchema = z
  .array(z.unknown(), "outputSchema must be an array")
  .superRefine((value, ctx) => {
    const error = validateOutputSchema(value);
    if (error) ctx.addIssue({ code: "custom", message: error });
  })
  .optional();

// Templates whose canonical instructions a caller may adopt by omitting
// prompt. Derived from the template data so the set cannot drift; blank is
// excluded because its prompt is empty, and rule templates because they have
// no instructions (their rule is adopted instead).
const STANDARD_TEMPLATE_IDS = DETECTOR_TEMPLATES.filter(
  (t) => t.id !== "blank" && templateType(t) === "llm",
).map((t) => t.id);

// Mirrors the cookie route's validation verbatim so both write surfaces
// reject the same payloads with the same messages — except prompt, which
// only this surface may omit to adopt a standard template's instructions.
// The model check below the schema is shared with that route the same way.
const inputSchema = z
  .object({
    name: nonEmptyString("name"),
    template: nonEmptyString("template"),
    // Checked with the type below: a rule detector takes any string (it has
    // no instructions), an LLM detector a non-empty one, as on the cookie route.
    prompt: z.unknown().optional(),
    sampleRate: sampleRateSchema.optional(),
    outputSchema: outputSchemaSchema,
    triggerConditions: triggerConditionsSchema,
    detectionSource: z
      .union(
        [z.literal("system"), z.literal("byok"), z.null()],
        'detectionSource must be "system" or "byok"',
      )
      .optional(),
    detectionModel: z.string().nullable().optional(),
    detectionProvider: z.string().nullable().optional(),
    enableRca: z.boolean("enableRca must be a boolean").optional(),
    enableSignals: z.boolean("enableSignals must be a boolean").optional(),
    enabled: z.boolean("enabled must be a boolean").optional(),
    // Checked with the type in the refinement below; the messages come from
    // the shared rules so the cookie route refuses the same payloads.
    type: z.unknown().optional(),
    ruleConfig: z.unknown().optional(),
  })
  .superRefine((value, ctx) => {
    const resolved = resolveDetectorType(value);
    if (!resolved.ok) {
      ctx.addIssue({ code: "custom", message: resolved.error });
      return;
    }
    // A rule detector has no instructions to adopt, so its prompt is optional.
    if (resolved.type === "rule") {
      if (value.prompt !== undefined && typeof value.prompt !== "string") {
        ctx.addIssue({ code: "custom", message: "prompt must be a string" });
      }
      return;
    }
    if (value.prompt !== undefined) {
      if (typeof value.prompt !== "string" || value.prompt.trim().length === 0) {
        ctx.addIssue({ code: "custom", message: "prompt must be a non-empty string" });
      }
      return;
    }
    if (STANDARD_TEMPLATE_IDS.includes(value.template)) return;
    ctx.addIssue({
      code: "custom",
      message: `prompt is required unless template is one of: ${STANDARD_TEMPLATE_IDS.join(", ")}`,
    });
  });

/** What the create transaction returns: the caller's result plus the audit
 *  entry to record once the transaction has committed. */
type TxOutcome = Promise<{
  result: ServiceResult<DetectorCreated>;
  audit?: AuditEntry;
  created?: CreatedDetector;
}>;

export async function createDetector(input: {
  actorUserId: string;
  projectId: string;
  name: string;
  template: string;
  prompt?: string;
  sampleRate?: number;
  outputSchema?: unknown[];
  triggerConditions?: unknown[];
  detectionSource?: "system" | "byok" | null;
  detectionModel?: string | null;
  detectionProvider?: string | null;
  enableRca?: boolean;
  enableSignals?: boolean;
  enabled?: boolean;
  /** "llm" or "rule"; defaults to the template's type. */
  type?: string;
  ruleConfig?: unknown;
  provenance: Provenance;
}): Promise<ServiceResult<DetectorCreated>> {
  // The transaction hands the audit entry back rather than writing it: a failed
  // audit INSERT would abort the transaction and discard the detector.
  let outcome: Awaited<TxOutcome>;
  try {
    outcome = await prisma.$transaction(async (tx): TxOutcome => {
      const project = await tx.project.findUnique({
        where: { id: input.projectId },
        select: { workspaceId: true, deleteTime: true },
      });
      if (!project || project.deleteTime !== null) {
        return {
          result: { ok: false, status: 404, error: "Project not found" },
        };
      }
      const member = await tx.workspaceMember.findUnique({
        where: {
          workspaceId_userId: {
            workspaceId: project.workspaceId,
            userId: input.actorUserId,
          },
        },
        select: { role: true },
      });
      if (!member) {
        // Same status and message as a missing project: a 403 here would tell a
        // signed-in outsider that the project id exists in someone else's
        // workspace, which the read paths deliberately never reveal.
        return {
          result: { ok: false, status: 404, error: "Project not found" },
        };
      }
      if (!hasMinRole(member.role, Role.MEMBER)) {
        return {
          result: { ok: false, status: 403, error: "Requires MEMBER role or higher" },
        };
      }

      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) {
        return {
          result: { ok: false, status: 400, error: parsed.error.issues[0].message },
        };
      }
      const { name, template, detectionSource, enableRca, enableSignals, enabled } = parsed.data;
      // Valid here: the schema refinement refused every unresolvable payload.
      const kind = resolveDetectorType(parsed.data) as Extract<
        ReturnType<typeof resolveDetectorType>,
        { ok: true }
      >;
      // The refinement checked prompt against the type.
      let prompt = parsed.data.prompt as string | undefined;
      let outputSchema = parsed.data.outputSchema;
      if (kind.type === "rule") {
        prompt = prompt ?? "";
      } else if (prompt === undefined) {
        // The schema rule only lets prompt be absent for a standard template,
        // so the canonical lookup cannot miss. A supplied outputSchema still
        // wins over the template's.
        const canonical = getTemplate(template)!;
        prompt = canonical.prompt;
        outputSchema = outputSchema ?? canonical.outputSchema;
      }
      const triggerConditions = (parsed.data.triggerConditions as unknown[] | undefined) ?? [];
      const resolvedSampleRate = parsed.data.sampleRate ?? DEFAULT_DETECTOR_SAMPLE_RATE;
      // A detector created at 0% sampling should not show as "enabled but never
      // fires" — default enabled to sampleRate > 0 so it starts paused instead.
      const resolvedEnabled = enabled ?? resolvedSampleRate > 0;

      // A model the workspace cannot run fails here, not on the detector's
      // first evaluation: the message lists what it can run, so a caller
      // that guessed an id (an agent, a script) can retry with a real one.
      // Reading the list is skipped for the plain default choice; a provider
      // beside a system model is not checked because the picker sends the
      // system provider's name there, and the worker ignores it.
      if (kind.type === "llm" && (parsed.data.detectionModel || detectionSource === "byok")) {
        const problem = detectorModelProblem(
          parsed.data,
          await listWorkspaceModels(project.workspaceId, { db: tx }),
        );
        if (problem !== null) {
          return { result: { ok: false, status: 400, error: problem } };
        }
      }

      // Idempotent create: a detector with the same name in this project is
      // returned as-is, so agent/CLI retries can't fan out duplicates. This
      // findFirst is the fast path; uq_detector_project_name is the backstop
      // that makes the idempotency atomic under concurrency.
      const existing = await tx.detector.findFirst({
        where: { projectId: input.projectId, name, ...USER_DETECTOR_WHERE },
        select: { id: true, name: true, projectId: true, enabled: true, sampleRate: true },
      });
      if (existing) {
        return { result: { ok: true, created: false, data: existing } };
      }

      const detector = await tx.detector.create({
        data: {
          projectId: input.projectId,
          name,
          template,
          type: kind.type,
          prompt,
          ...(kind.type === "rule" ? { ruleConfig: kind.ruleConfig as object } : {}),
          outputSchema: (outputSchema ?? []) as object,
          sampleRate: resolvedSampleRate,
          enabled: resolvedEnabled,
          enableRca: enableRca ?? true,
          // signalsEnabledAt defaults to now: a new detector groups from its first hit.
          enableSignals: enableSignals ?? true,
          detectionModel: parsed.data.detectionModel || null,
          detectionProvider: parsed.data.detectionProvider || null,
          detectionSource: detectionSource ?? null,
          ...(triggerConditions.length > 0
            ? { trigger: { create: { conditions: triggerConditions as object } } }
            : {}),
        },
        select: { id: true, name: true, projectId: true, enabled: true, sampleRate: true },
      });
      return {
        result: { ok: true, created: true, data: detector },
        audit: {
          actorUserId: input.actorUserId,
          operation: "create_detector",
          resourceType: "detector",
          resourceId: detector.id,
          workspaceId: project.workspaceId,
          projectId: input.projectId,
          summary: {
            name,
            template,
            type: kind.type,
            sampleRate: resolvedSampleRate,
            enabled: resolvedEnabled,
          },
          transport: input.provenance.transport,
          agentSessionId: input.provenance.agentSessionId ?? null,
        },
        created: {
          projectId: input.projectId,
          workspaceId: project.workspaceId,
          template,
          type: kind.type,
          prompt,
          detectionSource: detectionSource ?? null,
          detectionModel: parsed.data.detectionModel || null,
          triggerConditions,
          sampleRate: resolvedSampleRate,
          enabled: resolvedEnabled,
          enableRca: enableRca ?? true,
          enableSignals: enableSignals ?? true,
        },
      };
    });
  } catch (e) {
    if (!isPrismaKnownError(e, "P2002")) throw e;
    // The unique name index refused the create: either a concurrent
    // identical create won the race, or a Loop's hidden detector holds the
    // name. Postgres aborts the losing transaction, so re-read after
    // rollback; a user detector found here is the race, answered
    // idempotently as the fast path would have. The create only ran after
    // validation, so the parsed name is the raw input name.
    const raced = await prisma.detector.findFirst({
      where: { projectId: input.projectId, name: input.name, ...USER_DETECTOR_WHERE },
      select: { id: true, name: true, projectId: true, enabled: true, sampleRate: true },
    });
    if (raced) return { ok: true, created: false, data: raced };
    // No user detector holds the name, yet the name index refused it: a
    // Loop's hidden detector holds it. That detector is never handed back as
    // the caller's, so the name is simply taken.
    if (isNameCollision(e)) return DETECTOR_NAME_TAKEN;
    throw e;
  }

  const { result, audit, created } = outcome;
  if (audit) {
    await writeAudit(prisma, audit);
    // Only a detector this call created: a retry answered with the existing one,
    // a lost name race and a refused request all return without an audit entry.
    if (created) captureDetectorCreated(audit.actorUserId, audit.transport, created);
  }
  return result;
}

// The cookie route's per-field rules and messages, as a schema. Every field
// optional; `template` has no slot because it is set at creation and never
// changes. The detection fields accept null and "" as "unset", as the cookie
// route always has; name and prompt must be non-empty strings.
const detectionSourceMessage = 'detectionSource must be "system" or "byok"';
const patchSchema = z.object({
  name: nonEmptyString("name").optional(),
  prompt: nonEmptyString("prompt").optional(),
  outputSchema: outputSchemaSchema,
  sampleRate: sampleRateSchema.optional(),
  enabled: z.boolean("enabled must be a boolean").optional(),
  enableRca: z.boolean("enableRca must be a boolean").optional(),
  enableSignals: z.boolean("enableSignals must be a boolean").optional(),
  triggerConditions: triggerConditionsSchema,
  detectionModel: z.string("detectionModel must be a string").nullable().optional(),
  detectionProvider: z.string("detectionProvider must be a string").nullable().optional(),
  detectionSource: z
    .union(
      [z.literal("system"), z.literal("byok"), z.literal(""), z.null()],
      detectionSourceMessage,
    )
    .optional(),
  // Rule detectors only; checked against the stored type once it is read.
  ruleConfig: z.unknown().optional(),
});

/** The fields a detector patch may carry; validated by `patchSchema` at the call. */
export interface DetectorPatch {
  name?: string;
  prompt?: string;
  outputSchema?: unknown[];
  sampleRate?: number;
  enabled?: boolean;
  enableRca?: boolean;
  enableSignals?: boolean;
  triggerConditions?: unknown[];
  detectionModel?: string | null;
  detectionProvider?: string | null;
  detectionSource?: "system" | "byok" | "" | null;
  ruleConfig?: unknown;
}

/** The detector as the reads return it: the row with its trigger. */
export type DetectorRecord = Detector & { trigger: DetectorTrigger | null };

const DETECTOR_NOT_FOUND = { ok: false, status: 404, error: "Detector not found" } as const;
const DETECTOR_NAME_TAKEN = {
  ok: false,
  status: 409,
  error: "A detector with this name already exists",
} as const;

/**
 * Partially update a detector for a MEMBER of its project. Trigger conditions
 * replace the whole trigger through the nested relation; an empty array
 * removes it. Flipping `enabled` only writes the column: detection is
 * ingestion-triggered, so enabling starts nothing retroactively.
 */
export async function updateDetector(input: {
  actorUserId: string;
  projectId: string;
  detectorId: string;
  patch: DetectorPatch;
  provenance: Provenance;
}): Promise<UpdateResult<DetectorRecord>> {
  let outcome: Awaited<EditOutcome<UpdateResult<DetectorRecord>>>;
  try {
    outcome = await prisma.$transaction(async (tx): EditOutcome<UpdateResult<DetectorRecord>> => {
      const access = await requireProjectMember(tx, input.projectId, input.actorUserId);
      if (!access.ok) return { result: access };

      const parsed = patchSchema.safeParse(input.patch);
      if (!parsed.success) {
        return { result: { ok: false, status: 400, error: parsed.error.issues[0].message } };
      }
      const { triggerConditions, detectionModel, detectionProvider, detectionSource, ...rest } =
        parsed.data;
      const patch = {
        ...rest,
        // Falsy reads as "unset" on the detection fields, as on the create.
        detectionModel: detectionModel === undefined ? undefined : detectionModel || null,
        detectionProvider: detectionProvider === undefined ? undefined : detectionProvider || null,
        detectionSource: detectionSource === undefined ? undefined : detectionSource || null,
        triggerConditions: triggerConditions as unknown[] | undefined,
      };
      if (definedKeys(patch).length === 0) {
        return { result: { ok: false, status: 400, error: NO_FIELDS_MESSAGE } };
      }

      const existing = await tx.detector.findFirst({
        where: {
          id: input.detectorId,
          projectId: input.projectId,
          ...USER_DETECTOR_WHERE,
        },
        include: { trigger: true },
      });
      if (!existing) return { result: DETECTOR_NOT_FOUND };

      const typeProblem = detectorPatchTypeProblem(existing.type, patch);
      if (typeProblem) return { result: { ok: false, status: 400, error: typeProblem } };

      const { changed, data } = diffPatch(patch, {
        ...existing,
        triggerConditions: existing.trigger?.conditions ?? [],
      });
      if (changed.length === 0) return { result: { ok: true, data: existing, changed } };

      const { triggerConditions: conditions, ...columns } = data;
      const detector = await tx.detector.update({
        where: { id: existing.id },
        data: {
          ...(columns as Omit<typeof columns, "outputSchema" | "ruleConfig"> & {
            outputSchema?: object;
            ruleConfig?: object;
          }),
          // Turning signals on groups hits from now on, never the ones detected
          // while it was off.
          ...(columns.enableSignals === true ? { signalsEnabledAt: new Date() } : {}),
          ...(conditions === undefined
            ? {}
            : conditions.length > 0
              ? {
                  trigger: {
                    upsert: {
                      create: { conditions: conditions as object },
                      update: { conditions: conditions as object },
                    },
                  },
                }
              : { trigger: { delete: true } }),
        },
        include: { trigger: true },
      });
      return {
        result: { ok: true, data: detector, changed },
        audit: {
          actorUserId: input.actorUserId,
          operation: "update_detector",
          resourceType: "detector",
          resourceId: existing.id,
          workspaceId: access.workspaceId,
          projectId: input.projectId,
          summary: { changed },
          transport: input.provenance.transport,
          agentSessionId: input.provenance.agentSessionId ?? null,
        },
      };
    });
  } catch (e) {
    // Deleted concurrently between the scoped read and the write.
    if (isPrismaKnownError(e, "P2025")) return DETECTOR_NOT_FOUND;
    // The trigger upsert can raise its own P2002 (racing a concurrent first
    // insert on the trigger's detector-id key), so only the name index counts.
    if (isNameCollision(e)) return DETECTOR_NAME_TAKEN;
    throw e;
  }
  if (outcome.audit) await writeAudit(prisma, outcome.audit);
  return outcome.result;
}

/**
 * Hard-delete a detector for a MEMBER of its project. Existing findings keep
 * their detector id and stay readable.
 */
export async function deleteDetector(input: {
  actorUserId: string;
  projectId: string;
  detectorId: string;
  reason: string;
  provenance: Provenance;
}): Promise<DeleteResult> {
  const reason = validateDeleteReason(input.reason);
  if (!reason.ok) return reason;

  let outcome: Awaited<EditOutcome<DeleteResult>>;
  try {
    outcome = await prisma.$transaction(async (tx): EditOutcome<DeleteResult> => {
      const access = await requireProjectMember(tx, input.projectId, input.actorUserId);
      if (!access.ok) return { result: access };

      const existing = await tx.detector.findFirst({
        where: {
          id: input.detectorId,
          projectId: input.projectId,
          ...USER_DETECTOR_WHERE,
        },
      });
      if (!existing) return { result: DETECTOR_NOT_FOUND };

      await tx.detector.delete({ where: { id: existing.id } });
      return {
        result: { ok: true, data: { id: existing.id, name: existing.name }, reason: reason.reason },
        audit: {
          actorUserId: input.actorUserId,
          operation: "delete_detector",
          resourceType: "detector",
          resourceId: existing.id,
          workspaceId: access.workspaceId,
          projectId: input.projectId,
          summary: { name: existing.name, reason: reason.reason },
          transport: input.provenance.transport,
          agentSessionId: input.provenance.agentSessionId ?? null,
        },
      };
    });
  } catch (e) {
    if (isPrismaKnownError(e, "P2025")) return DETECTOR_NOT_FOUND;
    throw e;
  }
  if (outcome.audit) await writeAudit(prisma, outcome.audit);
  return outcome.result;
}
