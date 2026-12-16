import type { Prisma, PrismaClient } from "@prisma/client";

export interface LoopAttemptOwner {
  runId: string;
  loopId: string;
  projectId: string;
  sessionId: string;
  attempt: number;
  owner: string;
}

/** Execute a shared write while the run row is locked and the lease is valid. */
export async function withLoopAttempt<T>(
  db: PrismaClient,
  identity: LoopAttemptOwner,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T | null> {
  const expired = new Error("Loop attempt expired during write");
  try {
    return await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM loop_runs
        WHERE id = ${identity.runId} AND loop_id = ${identity.loopId} AND project_id = ${identity.projectId}
          AND session_id = ${identity.sessionId} AND attempts = ${identity.attempt}
          AND status = 'running' AND durable_owner = ${identity.owner}
          AND durable_lease_until > (clock_timestamp() AT TIME ZONE 'UTC')
          AND durable_deadline > (clock_timestamp() AT TIME ZONE 'UTC') AND durable_result IS NULL
        FOR UPDATE`;
      if (rows.length === 0) return null;
      const result = await write(tx);
      const valid = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM loop_runs WHERE id = ${identity.runId}
          AND durable_lease_until > (clock_timestamp() AT TIME ZONE 'UTC') AND durable_deadline > (clock_timestamp() AT TIME ZONE 'UTC')`;
      if (valid.length === 0) throw expired;
      return result;
    });
  } catch (error) {
    if (error === expired) return null;
    throw error;
  }
}

/** Claim an unowned or expired attempt without taking over an accepted result. */
export async function claimLoopAttempt(
  db: PrismaClient,
  identity: LoopAttemptOwner,
  leaseMs: number,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const count = await tx.$executeRaw`
    UPDATE loop_runs SET durable_owner = ${identity.owner},
      durable_lease_until = LEAST(durable_deadline, (clock_timestamp() AT TIME ZONE 'UTC') + ${leaseMs} * interval '1 millisecond')
    WHERE id = ${identity.runId} AND loop_id = ${identity.loopId} AND project_id = ${identity.projectId}
      AND session_id = ${identity.sessionId} AND attempts = ${identity.attempt}
      AND status = 'running' AND durable_result IS NULL
      AND durable_deadline > (clock_timestamp() AT TIME ZONE 'UTC')
      AND durable_owner IS NULL`;
    if (count !== 1) return false;
    await tx.$executeRaw`
      INSERT INTO loop_attempt_owners (owner, run_id, project_id, session_id, attempt)
      VALUES (${identity.owner}, ${identity.runId}, ${identity.projectId}, ${identity.sessionId}, ${identity.attempt})`;
    return true;
  });
}

export async function heartbeatLoopAttempt(
  db: PrismaClient,
  identity: LoopAttemptOwner,
  leaseMs: number,
): Promise<boolean> {
  const count = await db.$executeRaw`
    UPDATE loop_runs SET durable_lease_until = LEAST(durable_deadline, (clock_timestamp() AT TIME ZONE 'UTC') + ${leaseMs} * interval '1 millisecond')
    WHERE id = ${identity.runId} AND loop_id = ${identity.loopId} AND project_id = ${identity.projectId}
      AND session_id = ${identity.sessionId} AND attempts = ${identity.attempt}
      AND status = 'running' AND durable_owner = ${identity.owner}
      AND durable_lease_until > (clock_timestamp() AT TIME ZONE 'UTC') AND durable_deadline > (clock_timestamp() AT TIME ZONE 'UTC')
      AND durable_result IS NULL`;
  return count === 1;
}

/** Store a completed attempt while it still owns the run. */
export async function storeLoopAttemptResult(
  db: PrismaClient,
  identity: LoopAttemptOwner,
  result: Prisma.InputJsonValue,
): Promise<boolean> {
  const stored = await withLoopAttempt(db, identity, async (tx) => {
    await tx.$executeRaw`
      UPDATE loop_runs SET durable_result = ${JSON.stringify(result)}::jsonb WHERE id = ${identity.runId}`;
    return true;
  });
  return stored === true;
}

/** Release a claim only when execution has not been started by its consumer. */
export async function releaseUnstartedLoopAttempt(
  db: PrismaClient,
  identity: LoopAttemptOwner,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const count = await tx.$executeRaw`
      UPDATE loop_runs SET durable_owner = NULL, durable_lease_until = NULL
      WHERE id = ${identity.runId} AND loop_id = ${identity.loopId}
        AND project_id = ${identity.projectId} AND session_id = ${identity.sessionId}
        AND attempts = ${identity.attempt} AND status = 'running'
        AND durable_owner = ${identity.owner} AND durable_result IS NULL`;
    if (count !== 1) return false;
    await tx.$executeRaw`DELETE FROM loop_attempt_owners WHERE owner = ${identity.owner}
      AND run_id = ${identity.runId} AND project_id = ${identity.projectId}
      AND session_id = ${identity.sessionId} AND attempt = ${identity.attempt}`;
    return true;
  });
}
