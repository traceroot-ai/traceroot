/**
 * An in-memory attempt store with the attempt store's compare-and-set and lease
 * rules (row version, state, live lease owner), so the processor and tick can be
 * raced without a database. The real rules run against Postgres in core's
 * repair-attempts.db.test.ts.
 */
import { createHash } from "node:crypto";
import {
  canRepairTransition,
  isLeasedRepairState,
  originalCaseJsonl,
  REPAIR_HARNESS_SCORER,
  type RepairAttemptInputV1,
  type RepairOriginalCase,
} from "@traceroot/core/repair-attempts";

export interface FakeAttempt {
  id: string;
  projectId: string;
  state: string;
  stateReason: string | null;
  rowVersion: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  createTime: Date;
  input: RepairAttemptInputV1;
  inputVersion: number;
  receipts: Array<{
    kind: string;
    sha256: string;
    expiredAt: Date | null;
    sizeBytes?: number;
    exitCode?: number | null;
  }>;
  inputSha256?: string;
  cancelRequestedAt: Date | null;
  evidenceExpiredAt: Date | null;
  lastStateChangeAt?: Date;
  approvedAt?: Date | null;
  /** Whether the stored approval binds the attempt's current result (the store recomputes it). */
  approvalBinds?: boolean;
  publication?: unknown;
}

export const ORIGINAL: RepairOriginalCase = {
  id: "refund-create",
  input: { intent: "refund", orderId: "o-77" },
  expected: { tool: "refunds.create" },
};
export const CASE_BYTES = originalCaseJsonl(ORIGINAL);
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function inputFor(caseSha = sha256(CASE_BYTES)): RepairAttemptInputV1 {
  const s = (c: string) => c.repeat(64);
  return {
    version: 1,
    source: { traceId: "trace-1", spanId: null, findingId: null, signalId: null },
    repository: {
      provider: "github",
      installationId: 4242,
      repositoryId: 990001,
      owner: "acme",
      name: "support-agent",
      baseRef: "main",
      baseSha: "1".repeat(40),
    },
    recipe: {
      configPath: ".traceroot/repair.json",
      configSha256: s("1"),
      harness: { version: "1", path: "evals/repair-harness-v1.eval.ts", sha256: s("2") },
      entry: "repair/adapter.mjs",
      sourceRoots: ["src"],
      healthyDataset: { path: "evals/healthy.jsonl", sha256: s("3") },
      lockfile: { path: "package-lock.json", sha256: s("4") },
      toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
      workflow: {
        path: ".github/workflows/repair-gate.yml",
        workflowId: 7001,
        jobName: "TraceRoot repair gate",
        events: ["pull_request"],
        nodeVersion: "24.23.0",
        npmCiFlags: ["--ignore-scripts"],
      },
    },
    originalAssertion: { caseId: ORIGINAL.id, casesSha256: caseSha },
    reviewedBaseline: {
      runPath: "evals/baseline/run.json",
      runSha256: s("6"),
      casesPath: "evals/baseline/run.cases.jsonl",
      casesSha256: s("7"),
      lastChangedCommit: "3".repeat(40),
      confirmed: true,
    },
  };
}

/** Run files the harness would write for the original case scored `value`. */
export function runFiles(value: unknown): { run: Uint8Array; cases: Uint8Array } {
  const score = {
    scorer_name: REPAIR_HARNESS_SCORER,
    scorer_version: "1",
    value,
    passed: value === true,
  };
  const line = {
    schema_version: "1",
    case_id: ORIGINAL.id,
    status: "not_scored",
    input: ORIGINAL.input,
    output: { tool: "refunds.lookup" },
    expected: ORIGINAL.expected,
    scores: [score],
    scorer_errors: [],
    task_error: null,
  };
  const run = {
    schema_version: "1",
    kind: "eval_run",
    status: "completed",
    run_mode: "full",
    is_final: true,
    scorers: [{ name: REPAIR_HARNESS_SCORER, version: "1" }],
    counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
    artifact: { payloads: "complete" },
    cases: [{ case_id: ORIGINAL.id, scores: [score] }],
  };
  const enc = new TextEncoder();
  return { run: enc.encode(JSON.stringify(run)), cases: enc.encode(`${JSON.stringify(line)}\n`) };
}

export class FakeStore {
  readonly attempts = new Map<string, FakeAttempt>();
  now = new Date("2026-12-10T12:00:00Z");
  readonly deletedProjects = new Set<string>();

  add(overrides: Partial<FakeAttempt> = {}): FakeAttempt {
    const attempt: FakeAttempt = {
      id: "att_1",
      projectId: "proj_1",
      state: "pending",
      stateReason: null,
      rowVersion: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      createTime: new Date(this.now.getTime() - 5_000),
      input: inputFor(),
      inputVersion: 1,
      receipts: [{ kind: "original_case", sha256: sha256(CASE_BYTES), expiredAt: null }],
      cancelRequestedAt: null,
      evidenceExpiredAt: null,
      lastStateChangeAt: this.now,
      approvedAt: null,
      approvalBinds: true,
      publication: null,
      ...overrides,
    };
    this.attempts.set(attempt.id, attempt);
    return attempt;
  }

  get(id = "att_1"): FakeAttempt {
    return this.attempts.get(id)!;
  }

  /** Queries the tick made, and the rows they returned, to bound its cost. */
  findManyCalls = 0;
  rowsRead = 0;

  private live(a: FakeAttempt, now: Date) {
    return a.leaseOwner !== null && a.leaseExpiresAt !== null && a.leaseExpiresAt > now;
  }

  readonly db = {
    repairAttempt: {
      findFirst: async ({ where }: { where: { id: string; projectId: string } }) => {
        const a = this.attempts.get(where.id);
        return a && a.projectId === where.projectId ? structuredClone(a) : null;
      },
      /**
       * As the tick asks: one state (and project, when given), live projects only,
       * oldest first, up to a limit. With `distinct`, the first row per project,
       * read as Prisma does it: every matching row comes back, and the limit is
       * applied in memory.
       */
      findMany: async ({
        where,
        take,
        distinct,
      }: {
        where: {
          state: string;
          projectId?: string | { in: string[] };
          project: { deleteTime: null };
          approvedAt?: { not: null };
        };
        take: number;
        distinct?: ["projectId"];
      }) => {
        this.findManyCalls += 1;
        const seen = new Set<string>();
        const rows = this.matching(where);
        this.rowsRead += distinct ? rows.length : Math.min(rows.length, take);
        return rows
          .filter((a) => {
            if (!distinct) return true;
            if (seen.has(a.projectId)) return false;
            seen.add(a.projectId);
            return true;
          })
          .slice(0, take)
          .map((a) => ({
            id: a.id,
            projectId: a.projectId,
            rowVersion: a.rowVersion,
            createTime: a.createTime,
          }));
      },
      /** Projects with attempts matching `where`, by their oldest one, up to a limit (in SQL). */
      groupBy: async ({
        where,
        take,
      }: {
        by: ["projectId"];
        where: {
          state: string;
          projectId?: string | { in: string[] };
          project: { deleteTime: null };
          approvedAt?: { not: null };
        };
        _min: { createTime: true };
        orderBy: { _min: { createTime: "asc" } };
        take: number;
      }) => {
        this.findManyCalls += 1;
        const oldest = new Map<string, Date>();
        for (const a of this.matching(where)) {
          if (!oldest.has(a.projectId)) oldest.set(a.projectId, a.createTime);
        }
        const groups = [...oldest.entries()]
          .slice(0, take)
          .map(([projectId, createTime]) => ({ projectId, _min: { createTime } }));
        this.rowsRead += groups.length;
        return groups;
      },
    },
  };

  /** Attempts matching the tick's filter (one project, or a list of them), oldest first. */
  private matching(where: {
    state: string;
    projectId?: string | { in: string[] };
    approvedAt?: { not: null };
  }): FakeAttempt[] {
    const { projectId } = where;
    const inProject = (id: string) =>
      projectId === undefined ||
      (typeof projectId === "string" ? id === projectId : projectId.in.includes(id));
    return [...this.attempts.values()]
      .filter(
        (a) =>
          a.state === where.state &&
          inProject(a.projectId) &&
          (where.approvedAt === undefined || a.approvedAt != null) &&
          !this.deletedProjects.has(a.projectId),
      )
      .sort((a, b) => a.createTime.getTime() - b.createTime.getTime());
  }

  claim = async (
    _db: unknown,
    p: {
      projectId: string;
      attemptId: string;
      expectedRowVersion: number;
      to: string;
      owner: string;
      ttlMs: number;
      now?: Date;
    },
  ) => {
    const a = this.attempts.get(p.attemptId);
    const now = p.now ?? this.now;
    if (!a || a.projectId !== p.projectId)
      return { ok: false as const, reason: "not_found" as const };
    if (a.rowVersion !== p.expectedRowVersion)
      return { ok: false as const, reason: "stale" as const };
    if (!canRepairTransition(a.state, p.to))
      return { ok: false as const, reason: "invalid_transition" as const };
    // As in the store: a publication is re-entered only once its lease ran out, and
    // keeps its stage clock.
    const reclaim = a.state === p.to;
    if (reclaim && this.live(a, now)) return { ok: false as const, reason: "lease_held" as const };
    // As in the store: an idle attempt whose evidence has expired can only end.
    if (!reclaim && a.evidenceExpiredAt !== null) {
      return { ok: false as const, reason: "not_ready" as const, blockers: ["evidence_expired"] };
    }
    if (!reclaim && p.to === "publishing" && a.approvedAt == null) {
      return { ok: false as const, reason: "not_ready" as const, blockers: ["not_approved"] };
    }
    if (!reclaim && p.to === "publishing" && a.approvalBinds === false) {
      return { ok: false as const, reason: "not_ready" as const, blockers: ["approval_stale"] };
    }
    Object.assign(a, {
      state: p.to,
      stateReason: null,
      rowVersion: a.rowVersion + 1,
      leaseOwner: p.owner,
      leaseExpiresAt: new Date(now.getTime() + p.ttlMs),
      ...(reclaim ? {} : { lastStateChangeAt: now }),
    });
    return { ok: true as const, attempt: structuredClone(a) as never };
  };

  transition = async (
    _db: unknown,
    p: {
      projectId: string;
      attemptId: string;
      expectedRowVersion: number;
      to: string;
      reason?: string | null;
      leaseOwner?: string | null;
      now?: Date;
    },
  ) => {
    const a = this.attempts.get(p.attemptId);
    const now = p.now ?? this.now;
    if (!a || a.projectId !== p.projectId)
      return { ok: false as const, reason: "not_found" as const };
    if (a.rowVersion !== p.expectedRowVersion)
      return { ok: false as const, reason: "stale" as const };
    if (!canRepairTransition(a.state, p.to))
      return { ok: false as const, reason: "invalid_transition" as const };
    if (isLeasedRepairState(a.state) && !(p.leaseOwner === a.leaseOwner && this.live(a, now))) {
      return { ok: false as const, reason: "lease_not_held" as const };
    }
    // As in the store: a recorded cancel lets the holder only block the attempt, as cancelled.
    const cancelled = isLeasedRepairState(a.state) && a.cancelRequestedAt !== null;
    if (cancelled && p.to !== "blocked") {
      return { ok: false as const, reason: "cancel_requested" as const };
    }
    // As in the store: published names the recorded pull request.
    const recorded = a.publication as { pullRequest?: unknown } | null | undefined;
    if (p.to === "published" && !recorded?.pullRequest) {
      return {
        ok: false as const,
        reason: "not_ready" as const,
        blockers: ["publication_incomplete"],
      };
    }
    Object.assign(a, {
      state: p.to,
      stateReason: cancelled ? "cancelled" : (p.reason ?? null),
      rowVersion: a.rowVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastStateChangeAt: now,
    });
    return { ok: true as const, attempt: structuredClone(a) as never };
  };

  renew = async (
    _db: unknown,
    p: { attemptId: string; owner: string; ttlMs: number; now?: Date },
  ) => {
    const a = this.attempts.get(p.attemptId);
    const now = p.now ?? this.now;
    if (!a || !isLeasedRepairState(a.state) || a.leaseOwner !== p.owner || !this.live(a, now)) {
      return { ok: false as const };
    }
    a.leaseExpiresAt = new Date(now.getTime() + p.ttlMs);
    return { ok: true as const, leaseExpiresAt: a.leaseExpiresAt };
  };

  cancelRequested = async (_db: unknown, p: { attemptId: string }) =>
    this.attempts.get(p.attemptId)?.cancelRequestedAt != null;

  /** What a crashed worker leaves behind: the lease runs out, then the tick interrupts. */
  /** As the store lists them: expired leases, oldest first, of the given states only. */
  listExpired = async (
    _db: unknown,
    p: { now?: Date; limit?: number; states?: readonly string[]; liveProjects?: boolean },
  ) =>
    [...this.attempts.values()]
      .filter((a) => a.leaseOwner && a.leaseExpiresAt && a.leaseExpiresAt <= (p.now ?? this.now))
      .filter((a) => !p.states || p.states.includes(a.state))
      .filter((a) => !p.liveProjects || !this.deletedProjects.has(a.projectId))
      .sort((a, b) => a.leaseExpiresAt!.getTime() - b.leaseExpiresAt!.getTime())
      .slice(0, p.limit ?? 100)
      .map((a) => ({
        attemptId: a.id,
        projectId: a.projectId,
        state: a.state,
        rowVersion: a.rowVersion,
        leaseOwner: a.leaseOwner!,
        leaseExpiresAt: a.leaseExpiresAt!,
      }));

  interrupt = async (_db: unknown, p: { attemptId: string; now?: Date }) => {
    const a = this.attempts.get(p.attemptId);
    const now = p.now ?? this.now;
    if (!a || !["reproducing", "verifying"].includes(a.state)) {
      return { ok: false as const, reason: "invalid_transition" as const };
    }
    if (this.live(a, now)) return { ok: false as const, reason: "lease_held" as const };
    Object.assign(a, {
      state: "interrupted",
      stateReason: "lease_expired",
      rowVersion: a.rowVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    return { ok: true as const, attempt: structuredClone(a) as never };
  };
}
