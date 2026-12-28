/**
 * Publishing an approved repair: the protocol between the worker and the agent
 * service, and the publication record the agent keeps on the attempt as it writes.
 *
 * The worker claims an approved `awaiting_approval` attempt into `publishing` (or
 * reclaims a `publishing` one whose lease ran out) and asks the agent to publish
 * it. The agent writes to GitHub from the host, records each step's result on the
 * attempt before taking the next, and answers with the outcome. The worker owns
 * the attempt's state: it records `published` or `blocked`, or, when the outcome
 * is unknown, leaves the lease to lapse so the next claim reconciles what exists.
 */
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import {
  IdSchema,
  RepairPublicationSchema,
  RepairReasonCodeSchema,
  RowVersionSchema,
  type RepairPublication,
} from "./contracts.ts";
import { REPAIR_AGENT_PROTOCOL } from "./reproduction.ts";

export const REPAIR_PUBLISH_OPERATION = "publish";

/** The longest one publication call may run: the pin re-check, a few dozen GitHub writes and reads. */
export const REPAIR_PUBLISH_MAX_DEADLINE_MS = 10 * 60 * 1000;

/**
 * How long an attempt may stay `publishing` before the worker only reconciles it:
 * after this, a retry reads what exists and records it, and writes nothing new.
 */
export const REPAIR_PUBLISH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The branch a publication creates; owned by its attempt, never an existing branch. */
export function repairPublicationBranch(attemptId: string): string {
  return `traceroot/repair/${attemptId}`;
}

/**
 * `publish` writes what is missing; `reconcile` only reads what exists and records
 * it. The agent reconciles on its own when the rollout is off or the approver
 * lost access.
 */
export const REPAIR_PUBLISH_MODES = ["publish", "reconcile"] as const;
export type RepairPublishMode = (typeof REPAIR_PUBLISH_MODES)[number];

const LeaseOwnerSchema = z.string().min(1).max(128);

export const RepairPublishRequestSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    deadlineMs: z.number().int().positive().max(REPAIR_PUBLISH_MAX_DEADLINE_MS),
    mode: z.enum(REPAIR_PUBLISH_MODES),
  })
  .strict();
export type RepairPublishRequest = z.infer<typeof RepairPublishRequestSchema>;

/**
 * `published`: the pull request exists on the approved commit. `blocked`: nothing
 * more will be written; `publication` says what exists. `retry`: the outcome of a
 * write is not known yet (GitHub or the network failed); the worker leaves the
 * lease to lapse so the next claim reconciles.
 */
export const REPAIR_PUBLISH_OUTCOMES = ["published", "blocked", "retry"] as const;
export type RepairPublishOutcome = (typeof REPAIR_PUBLISH_OUTCOMES)[number];

export const RepairPublishAnswerSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    attemptId: IdSchema,
    projectId: IdSchema,
    leaseOwner: LeaseOwnerSchema,
    rowVersion: RowVersionSchema,
    outcome: z.enum(REPAIR_PUBLISH_OUTCOMES),
    reason: RepairReasonCodeSchema.nullable(),
    detail: z.string().max(2000),
    publication: RepairPublicationSchema.nullable(),
  })
  .strict()
  .refine(
    (a) => a.outcome !== "published" || a.publication?.pullRequest != null,
    "a published answer names its pull request",
  );
export type RepairPublishAnswer = z.infer<typeof RepairPublishAnswerSchema>;

/** A stored publication, or null when there is none or it is not readable as one. */
export function parseStoredRepairPublication(stored: unknown): RepairPublication | null {
  const parsed = RepairPublicationSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/**
 * Record what publishing has written so far, for the live holder of the attempt's
 * `publishing` lease at the row version it claimed. Fenced like a lease renewal: it
 * never changes the row version, so the holder still finishes with the version it
 * claimed, and a holder whose lease was reclaimed writes nothing (and must stop).
 */
export async function recordRepairPublication(
  db: Pick<PrismaClient, "repairAttempt">,
  params: {
    projectId: string;
    attemptId: string;
    leaseOwner: string;
    rowVersion: number;
    publication: RepairPublication;
    now?: Date;
  },
): Promise<{ ok: boolean }> {
  const parsed = RepairPublicationSchema.safeParse(params.publication);
  if (!parsed.success) return { ok: false };
  const now = params.now ?? new Date();
  const { count } = await db.repairAttempt.updateMany({
    where: {
      id: params.attemptId,
      projectId: params.projectId,
      state: "publishing",
      rowVersion: params.rowVersion,
      leaseOwner: params.leaseOwner,
      leaseExpiresAt: { gt: now },
      project: { deleteTime: null },
    },
    data: { publication: parsed.data },
  });
  return { ok: count === 1 };
}
