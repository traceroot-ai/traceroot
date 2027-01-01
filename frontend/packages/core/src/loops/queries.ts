/** Loop reads and their JSON shapes: the list with its roll-ups, one Loop, its runs, and memory. */
import type { Loop, LoopRun, Prisma } from "@prisma/client";
import {
  COUNTED_RUN_STATUSES,
  LOOP_REPLIED_MESSAGE_WHERE,
  type ExistingLoopSignal,
  type LoopDto,
  type LoopMemoryDto,
  type LoopRunDto,
  type LoopRunStatus,
  type LoopStatus,
  type LoopSummaryDto,
  type Paged,
  parseLoopRunTrigger,
  UNMETERED_RUN_TRIGGERS,
} from "./contracts.ts";
import { LOOP_GROUP_KEY_PREFIX, findingKeyOfGroupKey } from "./keys.ts";
import { scheduleFromColumns } from "./schedule.ts";

type Db = Prisma.TransactionClient;

/** A Loop row with the RCA setting of its hidden detector. */
export type LoopWithDetector = Loop & { detector: { enableRca: boolean } };

/** Include this on a Loop read that goes to loopToDto. */
export const LOOP_DETECTOR_INCLUDE = { detector: { select: { enableRca: true } } } as const;

export function loopToDto(loop: LoopWithDetector): LoopDto {
  return {
    id: loop.id,
    projectId: loop.projectId,
    detectorId: loop.detectorId,
    name: loop.name,
    template: loop.template,
    instructions: loop.instructions,
    schedule: scheduleFromColumns(loop),
    status: loop.status as LoopStatus,
    dryRun: loop.dryRun,
    enableRca: loop.detector.enableRca,
    model: loop.model,
    provider: loop.provider,
    source: loop.source as "system" | "byok" | null,
    lookbackHours: loop.lookbackHours,
    nextRunAt: loop.nextRunAt?.toISOString() ?? null,
    lastRunAt: loop.lastRunAt?.toISOString() ?? null,
    failureStreak: loop.failureStreak,
    createdBy: loop.createdBy,
    createTime: loop.createTime.toISOString(),
    updateTime: loop.updateTime.toISOString(),
  };
}

export function runToDto(run: LoopRun): LoopRunDto {
  return {
    id: run.id,
    loopId: run.loopId,
    seq: run.seq,
    trigger: parseLoopRunTrigger(run.trigger),
    slotAt: run.slotAt?.toISOString() ?? null,
    status: run.status as LoopRunStatus,
    attempts: run.attempts,
    sessionId: run.sessionId,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    summary: run.summary,
    findingKeys: run.findingKeys,
    tracesRead: run.tracesRead,
    error: run.error,
    metadata: (run.metadata as Record<string, unknown> | null) ?? null,
    costUsd: run.costUsd === null ? null : Number(run.costUsd),
    createTime: run.createTime.toISOString(),
  };
}

/** A run as the public API answers it: no session id, retry count or raw metadata (it holds pendingFindings). */
export function runToPublic(run: LoopRunDto) {
  const { sessionId: _sessionId, attempts: _attempts, metadata, ...rest } = run;
  const meta = metadata ?? {};
  const pick = (key: string) => (typeof meta[key] === "string" ? (meta[key] as string) : null);
  const [model, provider, source] = [pick("model"), pick("provider"), pick("source")];
  return {
    ...rest,
    toolCalls: typeof meta.toolCalls === "number" ? meta.toolCalls : null,
    modelUsed:
      model === null && provider === null && source === null ? null : { model, provider, source },
  };
}

/**
 * A Loop as the public API answers it: no creator or RCA setting, and its last
 * run as runToPublic shapes it.
 */
export function loopToPublic(loop: LoopSummaryDto) {
  const { createdBy: _createdBy, enableRca: _enableRca, lastRun, ...rest } = loop;
  return { ...rest, lastRun: lastRun ? runToPublic(lastRun) : null };
}

/**
 * Attach each Loop's last run, run count, mean cost and signal count. The last
 * run is one indexed lookup per Loop (a project has at most five), so the read
 * never scans a Loop's whole run history.
 */
async function summarize(db: Db, loops: LoopWithDetector[]): Promise<LoopSummaryDto[]> {
  if (loops.length === 0) return [];
  const loopIds = loops.map((l) => l.id);
  const detectorIds = loops.map((l) => l.detectorId);
  const [lastRuns, counted, signals] = await Promise.all([
    Promise.all(
      loopIds.map((loopId) =>
        db.loopRun.findFirst({ where: { loopId }, orderBy: { seq: "desc" } }),
      ),
    ),
    db.loopRun.groupBy({
      by: ["loopId"],
      where: { loopId: { in: loopIds }, status: { in: [...COUNTED_RUN_STATUSES] } },
      _count: { _all: true },
      _avg: { costUsd: true },
    }),
    db.signal.groupBy({
      by: ["detectorId"],
      where: { detectorId: { in: detectorIds }, mergedIntoId: null },
      _count: { _all: true },
    }),
  ]);
  const lastByLoop = new Map(lastRuns.flatMap((r) => (r ? [[r.loopId, r] as const] : [])));
  const countedByLoop = new Map(counted.map((c) => [c.loopId, c]));
  const signalsByDetector = new Map(signals.map((s) => [s.detectorId, s._count._all]));
  return loops.map((loop) => {
    const last = lastByLoop.get(loop.id);
    const stats = countedByLoop.get(loop.id);
    const avg = stats?._avg.costUsd;
    return {
      ...loopToDto(loop),
      lastRun: last ? runToDto(last) : null,
      runCount: stats?._count._all ?? 0,
      avgCostUsd: avg === null || avg === undefined ? null : Number(avg),
      signalCount: signalsByDetector.get(loop.detectorId) ?? 0,
    };
  });
}

export async function listLoops(
  db: Db,
  input: { projectId: string; search?: string | null; page: number; limit: number },
): Promise<Paged<LoopSummaryDto>> {
  const where: Prisma.LoopWhereInput = {
    projectId: input.projectId,
    ...(input.search ? { name: { contains: input.search, mode: "insensitive" as const } } : {}),
  };
  const [loops, total] = await Promise.all([
    db.loop.findMany({
      where,
      orderBy: [{ createTime: "asc" }, { id: "asc" }],
      skip: input.page * input.limit,
      take: input.limit,
      include: LOOP_DETECTOR_INCLUDE,
    }),
    db.loop.count({ where }),
  ]);
  return {
    data: await summarize(db, loops),
    meta: { page: input.page, limit: input.limit, total },
  };
}

export async function getLoopSummary(
  db: Db,
  projectId: string,
  loopId: string,
): Promise<LoopSummaryDto | null> {
  const loop = await db.loop.findFirst({
    where: { id: loopId, projectId },
    include: LOOP_DETECTOR_INCLUDE,
  });
  if (!loop) return null;
  return (await summarize(db, [loop]))[0];
}

/** A Loop as the public API answers it, or null when it is not in the project. */
export async function getPublicLoop(db: Db, projectId: string, loopId: string) {
  const loop = await getLoopSummary(db, projectId, loopId);
  return loop ? loopToPublic(loop) : null;
}

/**
 * A Loop's runs, newest first. `status` narrows to one outcome; `signalId` to
 * the runs that recorded that signal's finding, and to none when the signal is
 * not one of this Loop's.
 */
export async function listLoopRuns(
  db: Db,
  input: {
    projectId: string;
    loop: { id: string; detectorId: string };
    page: number;
    limit: number;
    status?: LoopRunStatus | null;
    signalId?: string | null;
  },
): Promise<Paged<LoopRunDto>> {
  const { page, limit } = input;
  let findingKey: string | null = null;
  if (input.signalId) {
    const signal = await db.signal.findFirst({
      where: { id: input.signalId, projectId: input.projectId, detectorId: input.loop.detectorId },
      select: { groupKey: true },
    });
    findingKey = findingKeyOfGroupKey(signal?.groupKey ?? null);
    if (!findingKey) return { data: [], meta: { page, limit, total: 0 } };
  }
  const where: Prisma.LoopRunWhereInput = {
    loopId: input.loop.id,
    ...(input.status ? { status: input.status } : {}),
    ...(findingKey ? { findingKeys: { has: findingKey } } : {}),
  };
  const [runs, total] = await Promise.all([
    db.loopRun.findMany({
      where,
      orderBy: { seq: "desc" },
      skip: page * limit,
      take: limit,
    }),
    db.loopRun.count({ where }),
  ]);
  return { data: runs.map(runToDto), meta: { page, limit, total } };
}

export async function getLoopRun(
  db: Db,
  loopId: string,
  runId: string,
): Promise<LoopRunDto | null> {
  const run = await db.loopRun.findFirst({ where: { id: runId, loopId } });
  return run ? runToDto(run) : null;
}

/**
 * Loop runs a Free workspace has used, read live: every run whose agent
 * replied, over the workspace's lifetime as the billing pass counts Free
 * usage, plus each running run that has not replied yet; unmetered runs are
 * left out. Gating on this instead of the hourly `loopBlocked` keeps the cap
 * between billing passes.
 */
export async function countFreeLoopRunsUsed(
  db: Db,
  workspaceId: string,
  pendingSessionId: string | null = null,
): Promise<number> {
  const replied = await db.aIMessage.groupBy({
    by: ["sessionId"],
    where: {
      workspaceId,
      kind: "loop",
      sessionId: { not: null },
      session: { metered: true },
      OR: LOOP_REPLIED_MESSAGE_WHERE,
    },
  });
  const repliedSessions = new Set(replied.map((row) => row.sessionId));
  const running = await db.loopRun.findMany({
    where: {
      status: "running",
      trigger: { notIn: [...UNMETERED_RUN_TRIGGERS] },
      project: { workspaceId },
    },
    select: { sessionId: true },
  });
  const notYetReplied = running.filter(
    (run) => run.sessionId === null || !repliedSessions.has(run.sessionId),
  );
  // Admission for a pending retry only needs room for a session that has not counted yet.
  if (pendingSessionId !== null) repliedSessions.delete(pendingSessionId);
  return repliedSessions.size + notYetReplied.length;
}

/**
 * Loop runs a project started since `since`, for its daily cap, counted from
 * records that outlive a deleted Loop (deleting a Loop deletes its runs, not
 * their sessions). A run counts once the agent service started its turn: that
 * turn's first row, the kickoff, is a Loop row in the run's own session, so
 * each session with a Loop row since then is one run. A run that failed before
 * that (its model could not be resolved, or the agent service refused it) has
 * no Loop row and does not count. Each running run whose session has no Loop
 * row yet counts too, so a run is counted from the start to its kickoff.
 *
 * Both parts are read in one statement, so they share one snapshot: a kickoff
 * the agent service commits meanwhile is seen by both parts or by neither, and
 * its run is counted exactly once. Unmetered runs are left out.
 */
export async function countProjectLoopRunsSince(
  db: Db,
  projectId: string,
  since: Date,
  pendingSessionId: string | null = null,
): Promise<number> {
  // create_time holds UTC without a zone: since_utc is `since` read as UTC too.
  const [row] = await db.$queryRaw<{ runs: bigint }[]>`
    WITH bound AS (SELECT ${since.toISOString()}::timestamptz AT TIME ZONE 'UTC' AS since_utc)
    SELECT
      (SELECT count(*) FROM ai_sessions s
        WHERE s.project_id = ${projectId}
          AND s.id IS DISTINCT FROM ${pendingSessionId}
          AND s.metered
          AND EXISTS (SELECT 1 FROM ai_messages m
            WHERE m.session_id = s.id AND m.kind = 'loop' AND m.create_time >= bound.since_utc))
      +
      (SELECT count(*) FROM loop_runs r
        WHERE r.project_id = ${projectId}
          AND r.status = 'running'
          AND NOT (r.trigger = ANY(${UNMETERED_RUN_TRIGGERS}))
          AND r.create_time >= bound.since_utc
          AND (r.session_id IS NULL OR NOT EXISTS (SELECT 1 FROM ai_messages m
            WHERE m.session_id = r.session_id AND m.kind = 'loop' AND m.create_time >= bound.since_utc)))
      AS runs
    FROM bound`;
  return Number(row?.runs ?? 0);
}

export function isExpired(memory: { expiresAt: Date | null }, now: Date): boolean {
  return memory.expiresAt !== null && memory.expiresAt.getTime() <= now.getTime();
}

/**
 * The project's memory notes, newest first; every note is shared by the
 * project's Loops. Expired ones are hidden unless asked for.
 */
export async function listMemory(
  db: Db,
  input: { projectId: string; now: Date; includeExpired?: boolean; limit?: number },
): Promise<LoopMemoryDto[]> {
  const rows = await db.loopMemory.findMany({
    where: {
      projectId: input.projectId,
      ...(input.includeExpired
        ? {}
        : { OR: [{ expiresAt: null }, { expiresAt: { gt: input.now } }] }),
    },
    include: { loop: { select: { name: true } } },
    orderBy: { updateTime: "desc" },
    take: input.limit,
  });
  return rows.map((row) => ({
    id: row.id,
    loopId: row.loopId,
    loopName: row.loop?.name ?? null,
    key: row.key,
    content: row.content,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    expired: isExpired(row, input.now),
    updatedByRunId: row.updatedByRunId,
    updateTime: row.updateTime.toISOString(),
  }));
}

/**
 * The signals a Loop already has, one per finding key: its hidden detector's
 * signals under a Loop group key, merged ones included (their key stays theirs),
 * most recently seen first. Each carries the reason and note people gave for
 * its current status when it is resolved or dismissed.
 */
export async function existingLoopSignals(
  db: Db,
  projectId: string,
  detectorId: string,
): Promise<ExistingLoopSignal[]> {
  const signals = await db.signal.findMany({
    where: { projectId, detectorId, groupKey: { startsWith: LOOP_GROUP_KEY_PREFIX } },
    orderBy: { lastSeenAt: "desc" },
    select: {
      id: true,
      groupKey: true,
      title: true,
      status: true,
      mergedIntoId: true,
      statusEvents: {
        where: { toStatus: { in: ["resolved", "dismissed"] } },
        orderBy: { createTime: "desc" },
        take: 1,
        select: { toStatus: true, reason: true, note: true },
      },
    },
  });
  const seen = new Set<string>();
  const result: ExistingLoopSignal[] = [];
  for (const signal of signals) {
    const key = findingKeyOfGroupKey(signal.groupKey);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    // A reason counts only while the signal still has the status it was given for.
    const decision = signal.statusEvents.find((event) => event.toStatus === signal.status);
    result.push({
      key,
      signalId: signal.id,
      title: signal.title,
      status: signal.status,
      reason: decision?.reason ?? null,
      note: decision?.note ?? null,
      mergedIntoId: signal.mergedIntoId,
    });
  }
  return result;
}
