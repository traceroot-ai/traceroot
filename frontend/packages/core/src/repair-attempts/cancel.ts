/**
 * Cancelling a repair attempt.
 *
 * A pending attempt has no lease, so a cancel blocks it at once (compare-and-set,
 * reason `cancelled`). A running stage is held by its lease owner, and only the
 * owner may leave it; so the cancel is recorded on the row, and the owner, which
 * reads it on every lease renewal, stops its work and blocks the attempt itself.
 * Once recorded, the owner can only block the attempt, and the reason stored is
 * `cancelled` whatever the owner gave, even when the cancel landed after its last
 * check. If no owner holds the lease any more, the attempt ends `interrupted`
 * instead. Every other state has nothing to cancel.
 */
import type { PrismaClient } from "@prisma/client";
import { REPAIR_CANCELLED_REASON } from "./contracts.ts";
import { transitionRepairAttempt } from "./writes.ts";

type Db = Pick<PrismaClient, "$transaction" | "repairAttempt">;

export type RepairCancelResult =
  | { ok: true; state: "blocked" | "cancelling" }
  | { ok: false; reason: "not_found" | "not_cancellable" };

/** States whose lease holder stops on a recorded cancel. */
export const CANCELLABLE_RUNNING_STATES = ["reproducing", "verifying"] as const;

/**
 * Cancel an attempt for `userId`, who the caller has already authorized. Safe to
 * repeat: a second cancel of a running attempt reports `cancelling` again, and one
 * of a cancelled attempt reports `not_cancellable`.
 */
export async function requestRepairAttemptCancel(
  db: Db,
  params: { projectId: string; attemptId: string; userId: string; now?: Date },
): Promise<RepairCancelResult> {
  const now = params.now ?? new Date();
  // A worker can claim a pending attempt between the read and the write; read again then.
  for (let round = 0; round < 3; round += 1) {
    const current = await db.repairAttempt.findFirst({
      where: { id: params.attemptId, projectId: params.projectId, project: { deleteTime: null } },
      select: { state: true, rowVersion: true, cancelRequestedAt: true },
    });
    if (!current) return { ok: false, reason: "not_found" };

    if (current.state === "pending") {
      const moved = await transitionRepairAttempt(db, {
        projectId: params.projectId,
        attemptId: params.attemptId,
        expectedRowVersion: current.rowVersion,
        to: "blocked",
        reason: REPAIR_CANCELLED_REASON,
        now,
      });
      if (moved.ok) return { ok: true, state: "blocked" };
      if (moved.reason === "not_found") return { ok: false, reason: "not_found" };
      continue;
    }

    if ((CANCELLABLE_RUNNING_STATES as readonly string[]).includes(current.state)) {
      if (current.cancelRequestedAt !== null) return { ok: true, state: "cancelling" };
      const { count } = await db.repairAttempt.updateMany({
        where: {
          id: params.attemptId,
          projectId: params.projectId,
          state: current.state,
          cancelRequestedAt: null,
          project: { deleteTime: null },
        },
        data: { cancelRequestedAt: now, cancelRequestedBy: params.userId },
      });
      if (count === 1) return { ok: true, state: "cancelling" };
      continue;
    }

    return { ok: false, reason: "not_cancellable" };
  }
  return { ok: false, reason: "not_cancellable" };
}

/** Whether a member asked to cancel this attempt. Read by its lease holder. */
export async function repairCancelRequested(
  db: Pick<PrismaClient, "repairAttempt">,
  params: { projectId: string; attemptId: string },
): Promise<boolean> {
  const row = await db.repairAttempt.findFirst({
    where: { id: params.attemptId, projectId: params.projectId },
    select: { cancelRequestedAt: true },
  });
  return row?.cancelRequestedAt != null;
}
