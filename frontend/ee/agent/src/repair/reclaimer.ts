/**
 * Reclaims repair sandboxes whose attempt no longer holds a live lease.
 *
 * The ordinary startup reclaimer only sees chat sandboxes (by their
 * `traceroot-sandbox-` name), and Daytona chat sandboxes clean themselves up.
 * Repair sandboxes are owned by their attempt instead: an agent restart leaves
 * the attempt's lease to expire, the attempt is recorded as interrupted, and
 * then this reclaimer destroys its sandboxes. A sandbox whose attempt still
 * holds a live lease is never touched, whichever agent instance created it.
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
  /**
   * Called before an attempt's sandboxes are destroyed: records the attempt as
   * interrupted when its lease expired. Returns false when the sandboxes must
   * stay (the lease was taken again in the meantime); throwing keeps them too.
   */
  release(attemptId: string): Promise<boolean>;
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

  // Release each expired attempt once, before any of its sandboxes goes.
  const released = new Map<string, boolean>();
  for (const attemptId of attemptIds) {
    if (live.has(attemptId)) continue;
    try {
      released.set(attemptId, await leases.release(attemptId));
    } catch (error) {
      console.warn(`[RepairReclaimer] Releasing attempt ${attemptId} failed: ${String(error)}`);
      released.set(attemptId, false);
    }
  }

  for (const sandbox of sandboxes) {
    // A repair sandbox without an attempt id has no lease that could be live.
    const mayGo = sandbox.attemptId === null || released.get(sandbox.attemptId) === true;
    if (!mayGo) {
      result.kept.push(sandbox.id);
      continue;
    }
    try {
      await source.destroy(sandbox.id);
      result.reclaimed.push(sandbox.id);
    } catch (error) {
      console.warn(
        `[RepairReclaimer] Could not destroy ${source.provider} sandbox ${sandbox.id}: ${String(error)}`,
      );
      result.failed.push(sandbox.id);
    }
  }
  return result;
}

/**
 * Whether the deployment switch for repair attempts is on (the same values the
 * attempt store accepts). Only decides whether Daytona is swept.
 */
export function repairAttemptsSwitchedOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["true", "1", "yes", "on"].includes(
    (env.REPAIR_ATTEMPTS_ENABLED ?? "").trim().toLowerCase(),
  );
}

/** How often a running agent looks for repair sandboxes to reclaim. */
export const REPAIR_RECLAIM_INTERVAL_MS = 5 * 60_000;

/**
 * Run the repair reclaimer now and then on an interval, for the configured
 * provider. Docker is always swept: listing by label is local and cheap, and a
 * deployment that turned repairs off still has its leftovers cleaned. Daytona
 * is swept only while repairs are switched on, so a deployment without them
 * makes no extra API calls; its repair sandboxes stop and delete themselves
 * after the auto-stop interval anyway. Returns a function that stops the timer.
 */
export function startRepairReclaimer(options: {
  provider: string;
  enabled: boolean;
  leases: RepairLeaseView;
  intervalMs?: number;
  source?: RepairSandboxSource;
}): () => void {
  let source: RepairSandboxSource | null = options.source ?? null;
  if (!source && options.provider === "docker") source = dockerRepairSandboxes();
  if (!source && options.provider === "daytona" && options.enabled)
    source = daytonaRepairSandboxes();
  if (!source) return () => {};
  const sweep = (from: RepairSandboxSource) => {
    void reclaimExpiredRepairSandboxes(from, options.leases)
      .then((result) => {
        if (result.reclaimed.length > 0) {
          console.log(`[RepairReclaimer] Reclaimed ${result.reclaimed.length} repair sandbox(es)`);
        }
      })
      .catch((error: unknown) => {
        // No Docker socket or a provider outage: nothing to reclaim this round.
        console.warn(`[RepairReclaimer] Sweep failed: ${String(error)}`);
      });
  };
  sweep(source);
  const active = source;
  const timer = setInterval(() => sweep(active), options.intervalMs ?? REPAIR_RECLAIM_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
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
