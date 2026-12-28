/**
 * Reclaims repair sandboxes whose attempt no longer holds a live lease.
 *
 * The ordinary startup reclaimer only sees chat sandboxes (by their
 * `traceroot-sandbox-` name), and Daytona chat sandboxes clean themselves up.
 * Repair sandboxes are owned by their attempt instead: an agent restart leaves
 * the attempt's lease to expire, the attempt is recorded as interrupted, and
 * then this reclaimer destroys its sandboxes. A sandbox whose attempt still
 * holds a live lease is never touched, whichever agent instance created it.
 * Only this deployment's sandboxes (by their deployment label) are listed, so
 * a Docker host or Daytona organisation shared with another deployment keeps
 * that deployment's sandboxes, whose attempts this store cannot see.
 */
import type { DaytonaV0Client } from "@daytona/sdk";
import { listRepairSandboxes, repairListingClient } from "../executors/daytona.js";
import { listRepairContainers, removeRepairContainer } from "../executors/docker.js";
import { repairDeploymentId } from "../executors/repair-profile.js";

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

/** How often a running agent looks for repair sandboxes to reclaim. */
export const REPAIR_RECLAIM_INTERVAL_MS = 5 * 60_000;

/**
 * Run the repair reclaimer now and then on an interval, for the configured
 * provider. Docker is always swept: listing by label is local and cheap, and a
 * deployment that turned repairs off still has its leftovers cleaned. Daytona
 * is swept for as long as repairs are switched on. While they are off it is
 * swept only until a sweep leaves nothing behind, so what an agent stopped
 * mid-run left is reclaimed once its lease expires, and a deployment with
 * nothing left makes one API call per start. A deployment that never set
 * repairs up has no deployment id and makes none. Returns a function that
 * stops the timer.
 */
export function startRepairReclaimer(options: {
  provider: string;
  enabled: boolean;
  leases: RepairLeaseView;
  intervalMs?: number;
  source?: RepairSandboxSource;
  /** This deployment's id; read from the environment when not given. */
  deploymentId?: string;
  env?: NodeJS.ProcessEnv;
}): () => void {
  let source: RepairSandboxSource | null = options.source ?? null;
  const untilClear = options.provider === "daytona" && !options.enabled;
  if (!source && (options.provider === "docker" || options.provider === "daytona")) {
    let deploymentId: string;
    try {
      deploymentId = options.deploymentId ?? repairDeploymentId(options.env);
    } catch (error) {
      // Without a deployment id no sandbox can be told apart as ours, and none
      // was created here: sweep nothing. Only a deployment with repairs on needs to know.
      if (options.enabled) {
        console.warn(`[RepairReclaimer] Not sweeping: ${(error as Error).message}`);
      }
      return () => {};
    }
    source =
      options.provider === "docker"
        ? dockerRepairSandboxes(deploymentId)
        : daytonaRepairSandboxes(deploymentId);
  }
  if (!source) return () => {};
  const active = source;
  const timer = setInterval(sweep, options.intervalMs ?? REPAIR_RECLAIM_INTERVAL_MS);
  timer.unref?.();
  sweep();
  return () => clearInterval(timer);

  function sweep(): void {
    void reclaimExpiredRepairSandboxes(active, options.leases)
      .then((result) => {
        if (result.reclaimed.length > 0) {
          console.log(`[RepairReclaimer] Reclaimed ${result.reclaimed.length} repair sandbox(es)`);
        }
        if (untilClear && result.kept.length === 0 && result.failed.length === 0) {
          clearInterval(timer);
        }
      })
      .catch((error: unknown) => {
        // No Docker socket or a provider outage: nothing to reclaim this round.
        console.warn(`[RepairReclaimer] Sweep failed: ${String(error)}`);
      });
  }
}

/** This deployment's repair containers on this Docker host. */
export function dockerRepairSandboxes(deploymentId: string): RepairSandboxSource {
  return {
    provider: "docker",
    list: async () =>
      (await listRepairContainers(deploymentId)).map((c) => ({ id: c.id, attemptId: c.attemptId })),
    destroy: removeRepairContainer,
  };
}

/**
 * This deployment's repair sandboxes in the Daytona organisation, found and
 * deleted by label. The client is built at the first sweep, so a deployment
 * without a Daytona key fails that sweep instead of the agent's start.
 */
export function daytonaRepairSandboxes(
  deploymentId: string,
  client?: DaytonaV0Client,
): RepairSandboxSource {
  const api = () => (client ??= repairListingClient());
  const byId = new Map<string, Awaited<ReturnType<typeof listRepairSandboxes>>[number]>();
  return {
    provider: "daytona",
    list: async () => {
      byId.clear();
      const found = await listRepairSandboxes(api(), deploymentId);
      for (const ref of found) byId.set(ref.id, ref);
      return found.map((ref) => ({ id: ref.id, attemptId: ref.attemptId }));
    },
    destroy: async (id) => {
      const ref = byId.get(id);
      if (!ref) throw new Error(`Sandbox ${id} was not listed as a repair sandbox`);
      await api().delete(ref.sandbox);
    },
  };
}
