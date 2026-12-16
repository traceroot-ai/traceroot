import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { LoopAttemptOwner } from "./ownership.ts";

export interface LoopCallUsage {
  model: string;
  provider: string;
  isByok: boolean;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

/** Keep late calls private for reconciliation after terminal settlement. */
export async function recordLoopCallUsage(
  db: PrismaClient,
  owner: LoopAttemptOwner,
  callIndex: number,
  usage: LoopCallUsage,
): Promise<boolean> {
  if (!Number.isSafeInteger(callIndex) || callIndex < 0) throw new Error("Invalid call index");
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ usage_finalized: boolean }>>`
      SELECT usage_finalized FROM loop_attempt_owners
      WHERE owner = ${owner.owner} AND run_id = ${owner.runId} AND project_id = ${owner.projectId}
        AND session_id = ${owner.sessionId} AND attempt = ${owner.attempt}
      FOR UPDATE`;
    if (!rows.length) throw new Error("Loop usage cannot be recorded");
    const inserted = await tx.$executeRaw`
      INSERT INTO loop_call_receipts (owner, call_index, model, provider, is_byok, input_tokens, output_tokens, cost, late)
      VALUES (${owner.owner}, ${callIndex}, ${usage.model}, ${usage.provider}, ${usage.isByok},
        ${usage.inputTokens}, ${usage.outputTokens}, ${usage.cost}, ${rows[0].usage_finalized})
      ON CONFLICT (owner, call_index) DO NOTHING`;
    if (inserted) return true;
    const existing = await tx.$queryRaw<Array<{ owner: string }>>`
      SELECT owner FROM loop_call_receipts WHERE owner = ${owner.owner} AND call_index = ${callIndex}
        AND model = ${usage.model} AND provider = ${usage.provider} AND is_byok = ${usage.isByok}
        AND input_tokens = ${usage.inputTokens} AND output_tokens = ${usage.outputTokens}
        AND cost = ${usage.cost}::numeric`;
    if (!existing.length) throw new Error("Loop usage cannot be recorded");
    return false;
  });
}

/** Publish the accumulated usage once after the owner has stopped executing. */
export async function finalizeLoopUsage(
  db: PrismaClient,
  owner: LoopAttemptOwner,
): Promise<boolean> {
  return db.$transaction((tx) => finalizeLoopUsageInTransaction(tx, owner));
}

export async function finalizeLoopUsageInTransaction(
  tx: Prisma.TransactionClient,
  owner: LoopAttemptOwner,
): Promise<boolean> {
  const id = `loop_usage_${createHash("sha256").update(owner.owner).digest("hex")}`;
  const rows = await tx.$queryRaw<Array<{ usage_finalized: boolean }>>`
      SELECT usage_finalized FROM loop_attempt_owners
      WHERE owner = ${owner.owner} AND run_id = ${owner.runId} AND project_id = ${owner.projectId}
        AND session_id = ${owner.sessionId} AND attempt = ${owner.attempt}
      FOR UPDATE`;
  if (!rows.length) throw new Error("Loop usage cannot be finalized");
  if (rows[0].usage_finalized) return false;
  const written = await tx.$executeRaw`
      INSERT INTO ai_messages (id, workspace_id, session_id, kind, turn_kind, role, content,
        model, provider, is_byok, input_tokens, output_tokens, cost_usd)
      SELECT ${id}, s.workspace_id, s.id, 'loop', 'loop_execution'::"TurnKind", 'assistant', '',
        latest.model, latest.provider, latest.is_byok, SUM(c.input_tokens)::int,
        SUM(c.output_tokens)::int, SUM(c.cost)
      FROM loop_call_receipts c JOIN loop_attempt_owners o ON o.owner = c.owner
      JOIN ai_sessions s ON s.id = o.session_id AND s.project_id = o.project_id
      JOIN LATERAL (SELECT model, provider, is_byok FROM loop_call_receipts
        WHERE owner = c.owner ORDER BY call_index DESC LIMIT 1) latest ON true
      WHERE c.owner = ${owner.owner}
      GROUP BY s.workspace_id, s.id, latest.model, latest.provider, latest.is_byok`;
  await tx.$executeRaw`UPDATE loop_attempt_owners SET usage_finalized = true WHERE owner = ${owner.owner}`;
  return written === 1;
}
