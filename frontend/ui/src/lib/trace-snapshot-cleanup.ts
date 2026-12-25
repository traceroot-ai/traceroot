import { prisma } from "@traceroot/core";

/** Delete a bounded batch on each scheduled tick. Concurrent ticks skip locked rows. */
export async function cleanupTraceSnapshots() {
  return prisma.$executeRaw`
    DELETE FROM trace_snapshots
    WHERE token_hash IN (
      SELECT token_hash FROM trace_snapshots
      WHERE expires_at <= now()
      ORDER BY expires_at
      LIMIT 1000
      FOR UPDATE SKIP LOCKED
    )
  `;
}
