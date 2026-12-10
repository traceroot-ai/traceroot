/**
 * Reclaims repair sandboxes whose attempt no longer holds a live lease.
 *
 * The ordinary startup reclaimer only sees chat sandboxes (by their
 * `traceroot-sandbox-` name), and Daytona chat sandboxes clean themselves up.
 * Repair sandboxes are owned by their attempt instead: an agent restart leaves
 * the attempt's lease to expire, the attempt is marked interrupted, and this
 * reclaimer destroys its sandboxes. A sandbox whose attempt still holds a live
 * lease is never touched, whichever agent instance created it.
 */
import type { Daytona } from "@daytonaio/sdk";
import { daytonaClient, listRepairSandboxes } from "../executors/daytona.js";
import { listRepairContainers, removeRepairContainer } from "../executors/docker.js";

/** How the reclaimer asks about attempt leases. Implemented over the attempt store. */
export interface RepairLeaseView {
  /**
   * The ids among `attemptIds` whose lease is live now. Throwing means "unknown",
   * and then nothing is reclaimed.
   */
  liveAttempts(attemptIds: string[]): Promise<Set<string>>;
  /** Called once per attempt after all of its sandboxes were destroyed. */
  onReclaimed?(attemptId: string): Promise<void>;
}

/** Where repair sandboxes are listed and destroyed (one provider). */
export interface RepairSandboxSource {
  provider: string;
  list(): Promise<Array<{ id: string; attemptId: string | null }>>;
  destroy(id: string): Promise<void>;
}

export interface ReclaimResult {
  reclaimed: string[];
  kept: string[];
  failed: string[];
}

export async function reclaimExpiredRepairSandboxes(
  source: RepairSandboxSource,
  leases: RepairLeaseView,
): Promise<ReclaimResult> {
  const result: ReclaimResult = { reclaimed: [], kept: [], failed: [] };
  const sandboxes = await source.list();
  if (sandboxes.length === 0) return result;

  const attemptIds = [
    ...new Set(sandboxes.map((s) => s.attemptId).filter((id): id is string => id !== null)),
  ];
  let live: Set<string>;
  try {
    live = await leases.liveAttempts(attemptIds);
  } catch (error) {
    console.warn(`[RepairReclaimer] Lease lookup failed; reclaiming nothing: ${String(error)}`);
    return { ...result, kept: sandboxes.map((s) => s.id) };
  }

  const failedAttempts = new Set<string>();
  const reclaimedAttempts = new Set<string>();
  for (const sandbox of sandboxes) {
    // A repair sandbox without an attempt id has no lease that could be live.
    if (sandbox.attemptId !== null && live.has(sandbox.attemptId)) {
      result.kept.push(sandbox.id);
      continue;
    }
    try {
      await source.destroy(sandbox.id);
      result.reclaimed.push(sandbox.id);
      if (sandbox.attemptId !== null) reclaimedAttempts.add(sandbox.attemptId);
    } catch (error) {
      console.warn(
        `[RepairReclaimer] Could not destroy ${source.provider} sandbox ${sandbox.id}: ${String(error)}`,
      );
      result.failed.push(sandbox.id);
      if (sandbox.attemptId !== null) failedAttempts.add(sandbox.attemptId);
    }
  }
  for (const attemptId of reclaimedAttempts) {
    if (failedAttempts.has(attemptId)) continue;
    await leases.onReclaimed?.(attemptId).catch((error: unknown) => {
      console.warn(
        `[RepairReclaimer] Recording attempt ${attemptId} as reclaimed failed: ${String(error)}`,
      );
    });
  }
  return result;
}

/** Repair containers on this Docker host. */
export function dockerRepairSandboxes(): RepairSandboxSource {
  return {
    provider: "docker",
    list: async () =>
      (await listRepairContainers()).map((c) => ({ id: c.id, attemptId: c.attemptId })),
    destroy: removeRepairContainer,
  };
}

/** Repair sandboxes in the Daytona organisation, found and deleted by label. */
export function daytonaRepairSandboxes(client: Daytona = daytonaClient()): RepairSandboxSource {
  const byId = new Map<string, Awaited<ReturnType<typeof listRepairSandboxes>>[number]>();
  return {
    provider: "daytona",
    list: async () => {
      byId.clear();
      const found = await listRepairSandboxes(client);
      for (const ref of found) byId.set(ref.id, ref);
      return found.map((ref) => ({ id: ref.id, attemptId: ref.attemptId }));
    },
    destroy: async (id) => {
      const ref = byId.get(id);
      if (!ref) throw new Error(`Sandbox ${id} was not listed as a repair sandbox`);
      await client.delete(ref.sandbox);
    },
  };
}
