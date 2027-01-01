import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { ModelSource } from "../llm-providers.ts";

/** A dispatched run no agent has claimed this long after it started is given up. */
export const LOOP_CLAIM_WAIT_MS = 60 * 60_000;

const NOW = Prisma.raw("(clock_timestamp() AT TIME ZONE 'UTC')");

const turnDeadline = Prisma.raw(
  "COALESCE((clock_timestamp() AT TIME ZONE 'UTC') + a.timeout_ms * interval '1 millisecond', a.deadline)",
);

const lease = (leaseMs: number, deadline = Prisma.raw("a.deadline")) =>
  Prisma.sql`LEAST(${deadline}, ${NOW} + ${leaseMs} * interval '1 millisecond')`;

// Expects `loop_run_attempts a` and `loop_runs r` in scope.
const owned = (owner: string) => Prisma.sql`r.id = a.run_id AND r.status = 'running'
  AND a.owner = ${owner} AND a.result IS NULL AND a.lease_until > ${NOW} AND a.deadline > ${NOW}`;

export interface ClaimedLoopAttempt {
  owner: string;
  runId: string;
  loopId: string;
  projectId: string;
  sessionId: string;
  deadline: Date;
  model: string | null;
  provider: string | null;
  source: ModelSource | null;
}

/** Only dispatchLoopAttempt writes the column, from a resolved model. */
function modelSource(value: string | null): ModelSource | null {
  if (value === null || value === ModelSource.SYSTEM || value === ModelSource.BYOK) return value;
  throw new Error(`loop_run_attempts.source is not a model source: ${value}`);
}

/**
 * Make the current attempt of a running run claimable. False if the run moved on.
 * It can wait for an agent until LOOP_CLAIM_WAIT_MS after the run started;
 * `timeoutMs` is the turn's own budget, which starts at the claim.
 */
export async function dispatchLoopAttempt(
  db: PrismaClient,
  job: {
    runId: string;
    attempt: number;
    sessionId: string;
    timeoutMs: number;
    model: string | null;
    provider: string | null;
    source: ModelSource | null;
  },
): Promise<boolean> {
  const count = await db.$executeRaw`
    INSERT INTO loop_run_attempts (run_id, attempt, session_id, deadline, timeout_ms, model, provider, source)
    SELECT r.id, r.attempts, r.session_id, r.started_at + ${LOOP_CLAIM_WAIT_MS} * interval '1 millisecond',
      ${job.timeoutMs}, ${job.model}, ${job.provider}, ${job.source}
    FROM loop_runs r
    WHERE r.id = ${job.runId} AND r.attempts = ${job.attempt} AND r.status = 'running'
      AND r.session_id = ${job.sessionId}
    ON CONFLICT DO NOTHING`;
  return count === 1;
}

/** Claim the attempt that has waited longest, and start its turn's deadline. */
export async function claimNextLoopAttempt(
  db: PrismaClient,
  leaseMs: number,
): Promise<ClaimedLoopAttempt | null> {
  const owner = randomUUID();
  const rows = await db.$queryRaw<
    Array<{
      run_id: string;
      loop_id: string;
      project_id: string;
      session_id: string;
      deadline: Date;
      model: string | null;
      provider: string | null;
      source: string | null;
    }>
  >`
    UPDATE loop_run_attempts a SET owner = ${owner}, deadline = ${turnDeadline},
      lease_until = ${lease(leaseMs, turnDeadline)}
    FROM loop_runs r
    WHERE r.id = a.run_id AND a.run_id = (
      SELECT c.run_id FROM loop_run_attempts c JOIN loop_runs cr ON cr.id = c.run_id
      WHERE cr.status = 'running' AND c.owner IS NULL AND c.result IS NULL AND c.deadline > ${NOW}
      ORDER BY c.deadline FOR UPDATE OF c SKIP LOCKED LIMIT 1)
    RETURNING a.run_id, r.loop_id, r.project_id, a.session_id, a.deadline, a.model, a.provider, a.source`;
  const row = rows[0];
  if (!row) return null;
  return {
    owner,
    runId: row.run_id,
    loopId: row.loop_id,
    projectId: row.project_id,
    sessionId: row.session_id,
    deadline: row.deadline,
    model: row.model,
    provider: row.provider,
    source: modelSource(row.source),
  };
}

export async function heartbeatLoopAttempt(
  db: PrismaClient,
  owner: string,
  leaseMs: number,
): Promise<boolean> {
  const count = await db.$executeRaw`
    UPDATE loop_run_attempts a SET lease_until = ${lease(leaseMs)}
    FROM loop_runs r WHERE ${owned(owner)}`;
  return count === 1;
}

/** Run a shared write while the attempt row is locked and still owned. */
export async function withLoopAttempt<T>(
  db: PrismaClient,
  owner: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T | null> {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ run_id: string }>>`
      SELECT a.run_id FROM loop_run_attempts a, loop_runs r WHERE ${owned(owner)} FOR UPDATE OF a`;
    if (rows.length === 0) return null;
    return write(tx);
  });
}

export async function storeLoopAttemptResult(
  db: PrismaClient,
  owner: string,
  result: Prisma.InputJsonValue,
): Promise<boolean> {
  const count = await db.$executeRaw`
    UPDATE loop_run_attempts a SET result = ${JSON.stringify(result)}::jsonb
    FROM loop_runs r WHERE ${owned(owner)}`;
  return count === 1;
}

/** Return a claim the consumer never started, to wait for as long as it could before. */
export async function releaseLoopAttempt(db: PrismaClient, owner: string): Promise<boolean> {
  const count = await db.$executeRaw`
    UPDATE loop_run_attempts a SET owner = NULL, lease_until = NULL,
      deadline = CASE WHEN a.timeout_ms IS NULL THEN a.deadline
        ELSE r.started_at + ${LOOP_CLAIM_WAIT_MS} * interval '1 millisecond' END
    FROM loop_runs r
    WHERE r.id = a.run_id AND a.owner = ${owner} AND a.result IS NULL`;
  return count === 1;
}

/** Lock a run's attempt and read its state against the DB clock. */
export async function lockLoopAttempt(
  tx: Prisma.TransactionClient,
  runId: string,
): Promise<{ result: Prisma.JsonValue | null; expired: boolean; lost: boolean } | null> {
  const rows = await tx.$queryRaw<
    Array<{ result: Prisma.JsonValue | null; expired: boolean; lost: boolean }>
  >`
    SELECT result, deadline <= ${NOW} AS expired,
      (owner IS NOT NULL AND lease_until <= ${NOW}) AS lost
    FROM loop_run_attempts WHERE run_id = ${runId} FOR UPDATE`;
  return rows[0] ?? null;
}
