/**
 * The repair reclaimer's view of attempt leases, over the repair attempt store.
 *
 * A sandbox may stay only while its attempt holds a live lease in a leased
 * state (reproducing, verifying or publishing). Otherwise the attempt is
 * released first: a reproducing or verifying attempt whose lease ran out is
 * moved to interrupted (compare-and-set, so a holder that renewed in time
 * wins), and only then are its sandboxes destroyed.
 */
import { prisma } from "@traceroot/core";
import {
  interruptExpiredRepairAttempt,
  isLeasedRepairState,
  isRepairLeaseLive,
} from "@traceroot/core/repair-attempts";
import type { RepairLeaseView } from "./reclaimer.js";

type AttemptStore = Pick<typeof prisma, "repairAttempt">;

export function attemptLeaseView(
  db: AttemptStore = prisma,
  now: () => Date = () => new Date(),
): RepairLeaseView {
  return {
    async liveAttempts(attemptIds) {
      if (attemptIds.length === 0) return new Set();
      const rows = await db.repairAttempt.findMany({
        where: { id: { in: attemptIds } },
        select: { id: true, state: true, leaseOwner: true, leaseExpiresAt: true },
      });
      const at = now();
      return new Set(
        rows
          .filter((row) => isLeasedRepairState(row.state) && isRepairLeaseLive(row, at))
          .map((row) => row.id),
      );
    },

    async release(attemptId) {
      const result = await interruptExpiredRepairAttempt(db, { attemptId, now: now() });
      if (result.ok) return true;
      switch (result.reason) {
        // The attempt is gone (its workspace was deleted): nothing can claim the sandbox.
        case "not_found":
          return true;
        // Taken again, or changed while we looked: keep it and look again next sweep.
        case "lease_held":
        case "stale":
          return false;
        default: {
          // Not a running stage (finished, blocked, or publishing): the sandbox
          // may go unless the attempt holds a live lease right now.
          const row = await db.repairAttempt.findUnique({
            where: { id: attemptId },
            select: { state: true, leaseOwner: true, leaseExpiresAt: true },
          });
          return !row || !(isLeasedRepairState(row.state) && isRepairLeaseLive(row, now()));
        }
      }
    },
  };
}
