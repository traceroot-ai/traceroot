import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { LoopAttemptOwner } from "./ownership.ts";

export interface LoopDispatch {
  runId: string;
  projectId: string;
  attempt: number;
  sessionId: string;
  deadline: Date;
  model: string | null;
  provider: string | null;
  source: "system" | "byok" | null;
}

/** Make an admitted attempt visible to agent consumers exactly once. */
export async function dispatchLoopAttempt(db: PrismaClient, job: LoopDispatch): Promise<boolean> {
  const count = await db.$executeRaw`
    UPDATE loop_runs r SET durable_ready = true, durable_deadline = ${job.deadline},
      durable_model = ${job.model},
      durable_provider = ${job.provider}, durable_source = ${job.source}
    WHERE r.id = ${job.runId} AND r.project_id = ${job.projectId} AND r.attempts = ${job.attempt}
      AND r.status = 'running' AND r.durable_deadline = ${job.deadline}
      AND NOT r.durable_ready AND r.session_id = ${job.sessionId} AND ${job.deadline} > (clock_timestamp() AT TIME ZONE 'UTC')
      AND EXISTS (SELECT 1 FROM ai_sessions s WHERE s.id = ${job.sessionId}
        AND s.project_id = r.project_id AND s.user_id IS NULL)`;
  return count === 1;
}

export interface ClaimedLoopAttempt {
  identity: LoopAttemptOwner;
  deadline: Date;
  model: string | null;
  provider: string | null;
  source: string | null;
}

/** Atomically claim work for its existing session. */
export async function claimNextLoopAttempt(
  db: PrismaClient,
  leaseMs: number,
): Promise<ClaimedLoopAttempt | null> {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        loop_id: string;
        project_id: string;
        session_id: string;
        attempts: number;
        durable_deadline: Date;
        durable_model: string | null;
        durable_provider: string | null;
        durable_source: string | null;
      }>
    >`
      SELECT r.id, r.loop_id, r.project_id, r.session_id, r.attempts,
        r.durable_deadline, r.durable_model, r.durable_provider, r.durable_source
      FROM loop_runs r JOIN ai_sessions s ON s.id = r.session_id AND s.project_id = r.project_id AND s.user_id IS NULL
      WHERE r.status = 'running' AND r.durable_deadline > (clock_timestamp() AT TIME ZONE 'UTC')
        AND r.durable_ready AND r.session_id IS NOT NULL AND r.durable_result IS NULL
        AND r.durable_owner IS NULL
      ORDER BY r.durable_deadline FOR UPDATE OF r SKIP LOCKED LIMIT 1`;
    const row = rows[0];
    if (!row) return null;
    const owner = randomUUID();
    await tx.$executeRaw`
      UPDATE loop_runs SET durable_owner = ${owner},
        durable_lease_until = LEAST(durable_deadline, (clock_timestamp() AT TIME ZONE 'UTC') + ${leaseMs} * interval '1 millisecond')
      WHERE id = ${row.id}`;
    await tx.$executeRaw`
      INSERT INTO loop_attempt_owners (owner, run_id, project_id, session_id, attempt)
      VALUES (${owner}, ${row.id}, ${row.project_id}, ${row.session_id}, ${row.attempts})`;
    return {
      identity: {
        runId: row.id,
        loopId: row.loop_id,
        projectId: row.project_id,
        sessionId: row.session_id,
        attempt: row.attempts,
        owner,
      },
      deadline: row.durable_deadline,
      model: row.durable_model,
      provider: row.durable_provider,
      source: row.durable_source,
    };
  });
}
