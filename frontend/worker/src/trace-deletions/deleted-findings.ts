import { prisma } from "@traceroot/core";

/**
 * Whether a trace deletion request holds this finding. A request stores its finding
 * ids before it deletes anything, so a match in any status (`deleting` or `done`)
 * means the finding's data is being deleted or is already gone, and a job for it must
 * not write it again. A request that has not counted yet has no ids and never matches.
 */
export async function isFindingDeleted(projectId: string, findingId: string): Promise<boolean> {
  const held = await prisma.traceDeletion.findFirst({
    where: { projectId, findingIds: { has: findingId } },
    select: { id: true },
  });
  return held !== null;
}
