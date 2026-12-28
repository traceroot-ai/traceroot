/**
 * The web app's repair routes, as the browser calls them. Types only from
 * `@traceroot/core/repair-attempts`: its index reaches server-only modules.
 */
import type {
  PrepareRepairAttemptRequest,
  RepairAttemptLink,
  RepairAttemptRead,
  RepairCiStatus,
  RepairStartCheckReady,
  RepairStartConfirmation,
  StartRepairAttemptRequest,
} from "@traceroot/core/repair-attempts";
import { throwIfImpersonationDenied } from "@/lib/api/errors";
import type { ReviewedCandidateFile } from "@/lib/repairs/candidate-review";

/** A refused repair request, with the route's reason code when it gave one. */
export class RepairRequestError extends Error {
  readonly status: number;
  readonly reason: string | null;
  readonly detail: string | null;
  readonly blockers: string[];

  constructor(status: number, body: Record<string, unknown>) {
    const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : null);
    super(text("error") ?? text("detail") ?? `Request failed (HTTP ${status})`);
    this.name = "RepairRequestError";
    this.status = status;
    this.reason = text("reason");
    this.detail = text("detail");
    this.blockers = Array.isArray(body.blockers)
      ? body.blockers.filter((b): b is string => typeof b === "string")
      : [];
  }
}

const base = (projectId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/repair-attempts`;
const attemptBase = (projectId: string, attemptId: string) =>
  `${base(projectId)}/${encodeURIComponent(attemptId)}`;

async function repairFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  if (!res.ok) {
    await throwIfImpersonationDenied(res);
    const body = await res.json().catch(() => ({}));
    throw new RepairRequestError(res.status, body && typeof body === "object" ? body : {});
  }
  return res.json() as Promise<T>;
}

export interface RepairAvailability {
  /** Repairs are on for this project. */
  enabled: boolean;
  /** This member may take repair actions at all. */
  write: boolean;
  actions: { start: boolean; approve: boolean; cancel: boolean };
  reason: "repairs_disabled" | "read_only" | "agent_unsupported" | "agent_unavailable" | null;
}

export interface RepairCandidateReview {
  seal: string;
  manifestSha256: string;
  diffSha256: string;
  baseSha: string;
  files: ReviewedCandidateFile[];
}

export type RepairPrepareAnswer =
  | (Pick<RepairStartCheckReady, "status" | "repository" | "recipe" | "reviewedBaseline"> & {
      originalCase: { caseId: string; casesSha256: string };
      confirm: RepairStartConfirmation;
    })
  | { status: "blocked"; reason: string; detail: string };

export const repairApi = {
  availability: (projectId: string) =>
    repairFetch<RepairAvailability>(`${base(projectId)}/availability`),
  attempt: (projectId: string, attemptId: string) =>
    repairFetch<{ attempt: RepairAttemptRead }>(attemptBase(projectId, attemptId)).then(
      (r) => r.attempt,
    ),
  candidate: (projectId: string, attemptId: string) =>
    repairFetch<RepairCandidateReview>(`${attemptBase(projectId, attemptId)}/candidate`),
  ciStatus: (projectId: string, attemptId: string) =>
    repairFetch<{ status: RepairCiStatus }>(`${attemptBase(projectId, attemptId)}/ci`).then(
      (r) => r.status,
    ),
  prepare: (projectId: string, body: PrepareRepairAttemptRequest) =>
    repairFetch<RepairPrepareAnswer>(`${base(projectId)}/prepare`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  start: (projectId: string, body: StartRepairAttemptRequest) =>
    repairFetch<{ attempt: RepairAttemptLink; created: boolean }>(base(projectId), {
      method: "POST",
      body: JSON.stringify(body),
    }),
  approve: (projectId: string, attemptId: string, body: { rowVersion: number; seal: string }) =>
    repairFetch<{ rowVersion: number }>(`${attemptBase(projectId, attemptId)}/approve`, {
      method: "POST",
      body: JSON.stringify({ ...body, sessionId: null }),
    }),
  cancel: (projectId: string, attemptId: string) =>
    repairFetch<{ state: string }>(`${attemptBase(projectId, attemptId)}/cancel`, {
      method: "POST",
    }),
};

/** The attempt's page in the web app. */
export const repairAttemptHref = (projectId: string, attemptId: string) =>
  `/projects/${encodeURIComponent(projectId)}/repairs/${encodeURIComponent(attemptId)}`;

/** Where a retained proof file opens, as plain text. */
export const repairEvidenceUrl = (projectId: string, attemptId: string, kind: string) =>
  `${attemptBase(projectId, attemptId)}/evidence/${encodeURIComponent(kind)}`;
