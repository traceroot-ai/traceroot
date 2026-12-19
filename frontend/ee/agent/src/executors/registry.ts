import type { Executor } from "./interface.js";

/** Sandboxes idle for longer than this are torn down. 0 disables the sweep. */
const DEFAULT_IDLE_TTL_MINUTES = 30;

export function idleTtlMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SANDBOX_IDLE_TTL_MINUTES;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_TTL_MINUTES * 60_000;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_IDLE_TTL_MINUTES * 60_000;
  return minutes * 60_000;
}

interface Entry {
  executor: Executor;
  lastUsedAt: number;
  /**
   * Requests currently holding this sandbox. A turn can run far longer than the
   * TTL — tool loops, a long RCA — and `lastUsedAt` alone only records when the
   * turn *started*, so a purely time-based sweep would `docker rm -f` a container
   * out from under a live request. An entry with a lease outstanding is never
   * idle, whatever the clock says.
   */
  leases: number;
  /**
   * Whether the sandbox was provisioned for a read-only session. A write-capable
   * sandbox (`readOnly: false`) may hold authenticated git/gh credentials and must
   * never be reused by a read-only session.
   */
  readOnly: boolean;
}

/**
 * Owns the sandbox executors of live sessions and reclaims them when they go
 * idle.
 *
 * Sessions were previously created and never deleted — the only two callers of
 * `destroy()` were an HTTP route nothing invokes and the shutdown handler — so a
 * long-running agent held every container it had ever created. An idle TTL gives
 * a container a bounded lifetime even when nothing ever tells us its session is
 * finished, mirroring Daytona's `autoStopInterval`.
 */
export class SandboxRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly create: (sessionId: string) => Executor;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: {
    create: (sessionId: string) => Executor;
    idleTtlMs: number;
    now?: () => number;
  }) {
    this.create = options.create;
    this.idleTtlMs = options.idleTtlMs;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Return the existing executor without creating or mutating it, if present. */
  peek(sessionId: string): Executor | undefined {
    return this.entries.get(sessionId)?.executor;
  }

  /** Whether the session's cached sandbox is read-only (`undefined` when none exists). */
  isReadOnly(sessionId: string): boolean | undefined {
    return this.entries.get(sessionId)?.readOnly;
  }

  /** The session's executor, created on first use. Marks the session as active. */
  acquire(sessionId: string, options?: { readOnly?: boolean }): Executor {
    // Admission closes before teardown starts. Without this, a request arriving
    // during shutdown could create a container after destroyAll() had taken its
    // snapshot, and nothing would ever destroy it.
    if (this.closed) {
      throw new Error("Sandbox registry is shutting down");
    }
    const readOnly = options?.readOnly ?? false;
    const existing = this.entries.get(sessionId);
    if (existing) {
      if (existing.readOnly !== readOnly) {
        throw new Error(
          readOnly
            ? "Cannot reuse a write-capable sandbox for a read-only session"
            : "Cannot reuse a read-only sandbox for a write-capable session",
        );
      }
      existing.lastUsedAt = this.now();
      return existing.executor;
    }
    const executor = this.create(sessionId);
    this.entries.set(sessionId, { executor, lastUsedAt: this.now(), leases: 0, readOnly });
    return executor;
  }

  /**
   * Hold the session's sandbox for the length of one request, returning the
   * function that gives it back.
   *
   * The sandbox cannot be swept while a hold is outstanding, and releasing it
   * restarts the idle clock from when the work finished rather than when it
   * started. The returned function is idempotent, so a `finally` that runs twice
   * on an aborted stream cannot decrement another request's hold.
   */
  retain(sessionId: string, options?: { readOnly?: boolean }): () => void {
    this.acquire(sessionId, options);
    const entry = this.entries.get(sessionId)!;
    entry.leases += 1;
    let released = false;

    return () => {
      if (released) return;
      released = true;
      entry.leases -= 1;
      entry.lastUsedAt = this.now();
    };
  }

  /** Tear down one session's sandbox. Safe to call for an unknown session. */
  async release(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    await entry.executor.destroy();
  }

  /** Tear down every sandbox idle for longer than the TTL. Returns their ids. */
  async sweepIdle(): Promise<string[]> {
    if (this.idleTtlMs <= 0) return [];
    const cutoff = this.now() - this.idleTtlMs;
    const stale = [...this.entries.entries()]
      .filter(([, entry]) => entry.leases === 0 && entry.lastUsedAt <= cutoff)
      .map(([sessionId]) => sessionId);

    // Settled, not all: one container that refuses to die must not strand the
    // rest for another TTL.
    await Promise.allSettled(stale.map((sessionId) => this.release(sessionId)));
    return stale;
  }

  /**
   * Run the idle sweep on an interval. The timer is unref'd so it never holds
   * the process open on its own.
   */
  startSweeping(intervalMs = 60_000): void {
    if (this.sweepTimer || this.idleTtlMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle().then((swept) => {
        if (swept.length > 0) {
          console.log(`[Agent] Reclaimed ${swept.length} idle sandbox(es)`);
        }
      });
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  stopSweeping(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  /**
   * Tear down every sandbox, concurrently. Sequential teardown was itself a leak
   * source: compose's default 10s stop grace period can expire partway through N
   * `docker rm -f` calls, after which SIGKILL leaves the remainder running.
   */
  async destroyAll(): Promise<void> {
    this.stopSweeping();
    // Close admission first, then drain. Snapshotting the map without closing
    // leaves a window where an in-flight request creates a container that the
    // teardown has already walked past, and the process exits owning it.
    this.closed = true;
    while (this.entries.size > 0) {
      const sessionIds = [...this.entries.keys()];
      await Promise.allSettled(sessionIds.map((sessionId) => this.release(sessionId)));
    }
  }
}

/**
 * Whether startup should reclaim sandboxes other agent instances left behind.
 *
 * Reclaim removes every sandbox on the Docker host that this instance did not
 * create, so it assumes one agent per Docker host. Replicas that share a host
 * set SANDBOX_RECLAIM_ON_START=false, or they would remove each other's live
 * sandboxes; the idle sweep still bounds what each one holds.
 */
export function reclaimOnStartFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SANDBOX_RECLAIM_ON_START?.trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "no");
}

/**
 * Start the sandbox housekeeping that applies to `provider`. Call it once the
 * server holds its port: a second process started by mistake on the same host
 * fails with EADDRINUSE before it gets here, so it never reclaims the running
 * instance's sandboxes.
 *
 * Docker and BoxLite sandboxes are ours to expire. A local BoxLite box runs
 * until the agent exits and a cloud box only stops, so the idle sweep removes
 * them; reclaim matches docker labels only. Daytona sandboxes are created with
 * an autoStopInterval and stop themselves, so the idle sweep must not destroy
 * them, and they carry none of the labels reclaim matches on.
 */
export async function startSandboxHousekeeping(options: {
  provider: string;
  registry: SandboxRegistry;
  reclaimOnStart: boolean;
  reclaim: () => Promise<unknown>;
}): Promise<void> {
  if (options.provider === "boxlite") {
    options.registry.startSweeping();
    return;
  }
  if (options.provider !== "docker") return;
  options.registry.startSweeping();
  if (options.reclaimOnStart) await options.reclaim();
}
